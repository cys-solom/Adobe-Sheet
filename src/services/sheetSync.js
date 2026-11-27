import { clearSoldGroupBadge } from './accountLookup';
import { executeMerchantTransfer } from '../utils/merchantTransfer';
import { supabase, isConfigured } from '../lib/supabase';
import { computeSheetPatch, isEmptyPatch } from '../utils/sheetPatch';

export const SHEETS_CHANGED = 'servicehub:sheets-changed';
export const SYNC_STATUS = 'servicehub:sync-status';
let channel;
const status = (state) => window.dispatchEvent(new CustomEvent(SYNC_STATUS, { detail: state }));

// Coalesce bursts of change notifications (one save used to fire several) into one event.
let notifyTimer = null;
export const notifySheets = () => {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
        notifyTimer = null;
        window.dispatchEvent(new Event(SHEETS_CHANGED));
    }, 80);
};

// ============ In-memory sheet cache ============
// Every screen used to download the whole custom_sheets_data table (~1 MB) on each change.
// The cache is kept current by local writes and by realtime/broadcast/interval refreshes,
// so screens can read it without hitting the network on every click.
const CACHE_TTL_WITHOUT_SYNC = 5000;
let sheetCache = null;
let sheetVersions = {};
let sheetCacheAt = 0;
let inflightRead = null;
let writeSeq = 0;
const writtenSeq = {};

const stamp = (value) => Date.parse(value) || 0;

const clone = (value) => (typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)));

const rememberRows = (rows) => {
    writeSeq += 1;
    if (!sheetCache) return;
    rows.forEach(row => {
        if (!row?.sheet_id) return;
        sheetCache[row.sheet_id] = clone(Array.isArray(row.records) ? row.records : []);
        sheetVersions[row.sheet_id] = stamp(row.updated_at);
        writtenSeq[row.sheet_id] = writeSeq;
    });
};

const broadcastChange = () => {
    if (!channel) return;
    // Do not block the UI waiting for the broadcast round-trip.
    Promise.resolve()
        .then(() => channel?.send({ type: 'broadcast', event: 'changed', payload: {} }))
        .catch(() => {});
};

// Set once the database tells us servicehub_patch_sheets is not installed; then we only do full uploads.
let patchUnavailable = false;

const buildPatches = (rows) => {
    if (patchUnavailable || !sheetCache) return null;
    const patches = [];
    for (const row of rows) {
        const previous = sheetCache[row.sheet_id];
        if (!Array.isArray(previous)) return null;
        const patch = computeSheetPatch(previous, Array.isArray(row.records) ? row.records : []);
        if (!patch) return null;
        if (!isEmptyPatch(patch)) patches.push({ sheet_id: row.sheet_id, ...patch });
    }
    return patches;
};

async function upsertSheetRows(rows) {
    // Fast path: send only the records that changed. Applied in one transaction on the server,
    // and it only touches those ids, so changes made by other devices are kept.
    const patches = buildPatches(rows);
    if (patches) {
        if (patches.length === 0) { rememberRows(rows); return; }
        const updatedAt = rows[0]?.updated_at || new Date().toISOString();
        const { error } = await supabase.rpc('servicehub_patch_sheets', { p_patches: patches, p_updated_at: updatedAt });
        if (!error) {
            rememberRows(rows.map(row => ({ ...row, updated_at: updatedAt })));
            return;
        }
        if (error.code === 'PGRST202' || error.code === '42883') patchUnavailable = true;
        else console.warn('Patch save failed, uploading the full sheet instead:', error);
    }

    // Full upload (original behaviour).
    const { error } = await supabase.from('custom_sheets_data').upsert(rows);
    if (error) throw error;
    rememberRows(rows);
}

// Store downloaded sheets, but never overwrite a sheet this device saved while the download was running.
const applyFetchedRows = (rows, startSeq, replaceAll) => {
    const nextCache = replaceAll ? {} : { ...sheetCache };
    const nextVersions = replaceAll ? {} : { ...sheetVersions };
    for (const row of rows || []) {
        const id = row.sheet_id;
        if (sheetCache && writtenSeq[id] > startSeq && id in sheetCache) {
            nextCache[id] = sheetCache[id];
            nextVersions[id] = sheetVersions[id];
            continue;
        }
        nextCache[id] = Array.isArray(row.records) ? row.records : [];
        nextVersions[id] = stamp(row.updated_at);
    }
    if (replaceAll && sheetCache) {
        Object.keys(writtenSeq).forEach(id => {
            if (writtenSeq[id] > startSeq && id in sheetCache) {
                nextCache[id] = sheetCache[id];
                nextVersions[id] = sheetVersions[id];
            }
        });
    }
    sheetCache = nextCache;
    sheetVersions = nextVersions;
};

async function fetchAllSheets() {
    const startSeq = writeSeq;
    const { data, error } = await supabase.from('custom_sheets_data').select('*');
    if (error) { status('error'); throw error; }
    applyFetchedRows(data, startSeq, true);
    sheetCacheAt = Date.now();
    status('saved');
    return sheetCache;
}

// Cheap refresh: ask only for each sheet's last-modified time (a few hundred bytes),
// then download just the sheets that actually changed.
async function fetchChangedSheets() {
    const startSeq = writeSeq;
    const { data: versions, error } = await supabase.from('custom_sheets_data').select('sheet_id, updated_at');
    if (error) { status('error'); throw error; }

    const serverIds = new Set((versions || []).map(row => row.sheet_id));
    const changed = (versions || [])
        .filter(row => !(row.sheet_id in sheetCache) || stamp(row.updated_at) !== sheetVersions[row.sheet_id])
        .map(row => row.sheet_id);
    const removed = Object.keys(sheetCache).filter(id => !serverIds.has(id) && !(writtenSeq[id] > startSeq));

    if (changed.length) {
        const { data, error: readError } = await supabase.from('custom_sheets_data').select('*').in('sheet_id', changed);
        if (readError) { status('error'); throw readError; }
        applyFetchedRows(data, startSeq, false);
    }
    if (removed.length) {
        sheetCache = { ...sheetCache };
        sheetVersions = { ...sheetVersions };
        removed.forEach(id => { delete sheetCache[id]; delete sheetVersions[id]; });
    }
    sheetCacheAt = Date.now();
    status('saved');
    return sheetCache;
}

const cacheIsFresh = () => Boolean(sheetCache) && (channel || Date.now() - sheetCacheAt < CACHE_TTL_WITHOUT_SYNC);

// force: make sure the copy matches the server (version check + download only what changed).
async function loadSheets({ force = false } = {}) {
    if (!isConfigured) throw new Error('قاعدة البيانات غير متصلة');
    if (!force && cacheIsFresh()) return sheetCache;
    if (!inflightRead) {
        inflightRead = (sheetCache ? fetchChangedSheets() : fetchAllSheets())
            .finally(() => { inflightRead = null; });
    }
    return inflightRead;
}

// Up-to-date copies of the requested sheets, in the shape of custom_sheets_data rows.
async function readSheetRows(sheetIds) {
    try {
        const sheets = await loadSheets({ force: true });
        return {
            data: sheetIds.filter(id => id in sheets).map(id => ({ sheet_id: id, records: clone(sheets[id]) })),
            error: null
        };
    } catch (error) {
        return { data: null, error };
    }
}

export async function readCloudSheets(options) {
    return clone(await loadSheets(options));
}

export async function readCloudSheet(sheetId) {
    const sheets = await loadSheets();
    return clone(Array.isArray(sheets[sheetId]) ? sheets[sheetId] : []);
}

export async function readCloudSheetCounts() {
    const sheets = await loadSheets();
    return Object.fromEntries(
        Object.entries(sheets).map(([id, records]) => [id, Array.isArray(records) ? records.length : 0])
    );
}

export async function writeCloudSheet(sheetId, records) {
    if (!isConfigured) throw new Error('قاعدة البيانات غير متصلة');
    status('saving');
    try {
        await upsertSheetRows([{ sheet_id: sheetId, records, updated_at: new Date().toISOString() }]);
    } catch (error) { status('error'); throw error; }
    status('saved');
    notifySheets();
    // Broadcast only an invalidation signal, never account credentials.
    broadcastChange();
}

export async function transferClientsToMerchant(request) {
    if (!isConfigured) throw new Error('قاعدة البيانات غير متصلة');
    try {
        const result = await executeMerchantTransfer(request, {
            readSheets: () => readCloudSheets({ force: true }),
            writeSheets: async rows => {
                status('saving');
                await upsertSheetRows(rows);
            }
        });
        status('saved');
        notifySheets();
        broadcastChange();
        return result;
    } catch (error) {
        status('error');
        throw error;
    }
}

const getAccountKey = (value) => String(value || '').trim().toLowerCase();

const isPersonalSaleRecord = (record) => (
    record.accountUsageMode === 'personal'
    || record.saleType === 'personal'
    || record.deviceType === 'شخصي'
    || record.deviceType === 'جهازين'
);

const getAccountRecordStatus = (uses, maxUses, hasPersonalSale) => {
    if (uses <= 0) return 'available';
    if (uses >= maxUses) return hasPersonalSale ? 'personal_full' : 'shared_full';
    return 'shared_one_device';
};

export function recalculateAccountUsage(accountRecords = [], activeSaleRecords = []) {
    const usage = new Map();

    accountRecords.forEach(acc => {
        const keys = [acc.id, acc.email, acc.selectedAccount].map(getAccountKey).filter(Boolean);
        keys.forEach(key => {
            if (!usage.has(key)) usage.set(key, { uses: 0, hasPersonalSale: false });
        });
    });

    activeSaleRecords.forEach(record => {
        if (record.deletedAt || record.renewalStatus === 'not_renewed' || record.nonRenewedAt) return;
        const selectedKey = getAccountKey(record.selectedAccount);
        const emailKey = getAccountKey(record.email);
        if (!selectedKey && !emailKey) return;

        const isPersonal = isPersonalSaleRecord(record);
        const delta = isPersonal ? 2 : 1;
        const keys = Array.from(new Set([selectedKey, emailKey].filter(Boolean)));

        keys.forEach(key => {
            const current = usage.get(key) || { uses: 0, hasPersonalSale: false };
            current.uses += delta;
            current.hasPersonalSale = current.hasPersonalSale || isPersonal;
            usage.set(key, current);
        });
    });

    return accountRecords.map(acc => {
        const keys = [acc.id, acc.email, acc.selectedAccount].map(getAccountKey).filter(Boolean);
        const merged = keys.reduce((state, key) => {
            const item = usage.get(key);
            if (!item) return state;
            return {
                uses: Math.max(state.uses, item.uses),
                hasPersonalSale: state.hasPersonalSale || item.hasPersonalSale
            };
        }, { uses: 0, hasPersonalSale: false });

        const maxUses = Math.max(1, Number(acc.maxUses || 2));
        const currentUses = Math.min(maxUses, Math.max(0, merged.uses));
        const recalculated = {
            ...clearSoldGroupBadge(acc, activeSaleRecords),
            currentUses,
            maxUses,
            accountUsageStatus: getAccountRecordStatus(currentUses, maxUses, merged.hasPersonalSale)
        };
        // Leave untouched accounts exactly as they were so only real changes get saved.
        const { updated_at: _oldStamp, ...before } = acc;
        const { updated_at: _newStamp, ...after } = recalculated;
        if (JSON.stringify(before) === JSON.stringify(after)) return acc;
        return { ...recalculated, updated_at: new Date().toISOString() };
    });
}


const matchesAccountRecord = (account, saleRecord) => {
    const accountKeys = [account.id, account.email, account.selectedAccount].map(getAccountKey).filter(Boolean);
    const saleKeys = [saleRecord.selectedAccount, saleRecord.email].map(getAccountKey).filter(Boolean);
    return accountKeys.some(key => saleKeys.includes(key));
};

export async function markSubscriptionNotRenewed({ sheetId, recordId, newPassword = '' }) {
    if (!isConfigured) throw new Error('Database is not connected');
    if (!sheetId || !recordId) throw new Error('Subscription data is incomplete');

    status('saving');
    const sheetIds = Array.from(new Set([sheetId, 'account_data', 'client_data', 'merchant_data']));
    const { data, error } = await readSheetRows(sheetIds);

    if (error) { status('error'); throw error; }

    const rows = {};
    (data || []).forEach(row => {
        rows[row.sheet_id] = Array.isArray(row.records) ? row.records : [];
    });

    const nowIso = new Date().toISOString();
    let targetRecord = null;
    const targetRecords = (rows[sheetId] || []).map(record => {
        if (String(record.id) !== String(recordId)) return record;
        targetRecord = record;
        return {
            ...record,
            renewalStatus: 'not_renewed',
            nonRenewedAt: nowIso,
            releasedAccountAt: nowIso,
            notes: [record.notes, 'Not renewed - password reset and account returned to stock'].filter(Boolean).join(' | '),
            updated_at: nowIso
        };
    });

    if (!targetRecord) throw new Error('Subscription record was not found');

    const activeSales = [
        ...(sheetId === 'client_data' ? targetRecords : (rows.client_data || [])),
        ...(sheetId === 'merchant_data' ? targetRecords : (rows.merchant_data || []))
    ];

    const getRemainingUsesForAccount = (account) => activeSales.reduce((total, sale) => {
        if (sale.deletedAt || sale.renewalStatus === 'not_renewed' || sale.nonRenewedAt) return total;
        if (!matchesAccountRecord(account, sale)) return total;
        return total + (isPersonalSaleRecord(sale) ? 2 : 1);
    }, 0);

    const updatedAccountRows = (rows.account_data || []).map(account => {
        if (!matchesAccountRecord(account, targetRecord)) return account;
        const remainingUses = getRemainingUsesForAccount(account);
        const shouldResetPassword = Boolean(String(newPassword || '').trim());
        return {
            ...account,
            ...(shouldResetPassword ? { password2: String(newPassword).trim() } : {}),
            currentUses: remainingUses,
            accountUsageStatus: remainingUses <= 0 ? 'available_reused_after_expiry' : account.accountUsageStatus,
            reusedAfterExpiry: true,
            releasedAccountAt: nowIso,
            lastReleasedFromCustomer: targetRecord.email || targetRecord.name || targetRecord.id || '',
            notes: [account.notes, remainingUses <= 0 ? 'Reused after expired subscription without renewal' : 'One device returned after customer did not renew'].filter(Boolean).join(' | '),
            updated_at: nowIso
        };
    });
    const recalculatedAccounts = recalculateAccountUsage(updatedAccountRows, activeSales).map(account => (
        account.reusedAfterExpiry
            ? { ...account, accountUsageStatus: account.currentUses > 0 ? account.accountUsageStatus : 'available_reused_after_expiry' }
            : account
    ));

    const notRenewedRows = [
        { sheet_id: sheetId, records: targetRecords, updated_at: nowIso },
        { sheet_id: 'account_data', records: recalculatedAccounts, updated_at: nowIso }
    ];
    try { await upsertSheetRows(notRenewedRows); }
    catch (upsertError) { status('error'); throw upsertError; }

    status('saved');
    notifySheets();
    broadcastChange();

    return { record: targetRecord, accounts: recalculatedAccounts };
}
export async function syncAccountUsageFromCloudSheets(extraRows = {}) {
    if (!isConfigured) throw new Error('قاعدة البيانات غير متصلة');

    // Only download the sheets the caller did not already hand us.
    const sheetIds = ['account_data', 'client_data', 'merchant_data']
        .filter(sheetId => !Array.isArray(extraRows?.[sheetId]));
    const { data, error } = sheetIds.length
        ? await readSheetRows(sheetIds)
        : { data: [], error: null };

    if (error) {
        status('error');
        throw error;
    }

    const rows = {};
    (data || []).forEach(row => {
        rows[row.sheet_id] = Array.isArray(row.records) ? row.records : [];
    });
    Object.entries(extraRows || {}).forEach(([sheetId, records]) => {
        rows[sheetId] = Array.isArray(records) ? records : [];
    });

    const accountRecords = rows.account_data || [];
    const activeSales = [
        ...(rows.client_data || []),
        ...(rows.merchant_data || [])
    ];
    const updatedAccountRecords = recalculateAccountUsage(accountRecords, activeSales);

    // Usage did not change (e.g. a plain edit): skip re-uploading the whole accounts sheet.
    const withoutStamp = (list) => JSON.stringify(list.map(({ updated_at, ...rest }) => rest));
    if (withoutStamp(updatedAccountRecords) === withoutStamp(accountRecords)) {
        status('saved');
        notifySheets();
        return accountRecords;
    }

    const accountRow = {
        sheet_id: 'account_data',
        records: updatedAccountRecords,
        updated_at: new Date().toISOString()
    };
    try { await upsertSheetRows([accountRow]); }
    catch (upsertError) {
        status('error');
        throw upsertError;
    }

    status('saved');
    notifySheets();
    broadcastChange();

    return updatedAccountRecords;
}

export async function sellCloudAccount(record, accountId, targetSheetId = 'client_data') {
    if (!isConfigured) throw new Error('قاعدة البيانات غير متصلة');
    status('saving');

    // 1. Fetch current target sheet and account_data rows
    const sheetIds = Array.from(new Set([targetSheetId, 'account_data', 'client_data', 'merchant_data']));
    const { data: sheetsData, error: readError } = await readSheetRows(sheetIds);

    if (readError) {
        status('error');
        throw readError;
    }

    const targetRow = sheetsData?.find(r => r.sheet_id === targetSheetId);
    const accountRow = sheetsData?.find(r => r.sheet_id === 'account_data');

    const targetRecords = Array.isArray(targetRow?.records) ? targetRow.records : [];
    const accountRecords = Array.isArray(accountRow?.records) ? accountRow.records : [];

    // 2. Prepend new record to target sheet
    const newRecord = {
        ...record,
        id: record.id || ('REC-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7)),
        created_at: record.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
    };
    const updatedTargetRecords = [newRecord, ...targetRecords.filter(r => r.id !== newRecord.id)];

    const existingOtherSales = (sheetsData || [])
        .filter(row => row.sheet_id !== targetSheetId && ['client_data', 'merchant_data'].includes(row.sheet_id))
        .flatMap(row => Array.isArray(row.records) ? row.records : []);
    const updatedAccountRecords = recalculateAccountUsage(accountRecords, [
        ...updatedTargetRecords,
        ...existingOtherSales
    ]);

    // 4. Save both sheets to Supabase
    const upsertRows = [
        { sheet_id: targetSheetId, records: updatedTargetRecords, updated_at: new Date().toISOString() }
    ];
    upsertRows.push({
        sheet_id: 'account_data', records: updatedAccountRecords, updated_at: new Date().toISOString()
    });

    try { await upsertSheetRows(upsertRows); }
    catch (upsertError) {
        status('error');
        throw upsertError;
    }

    status('saved');
    notifySheets();
    broadcastChange();
}

export function startSheetSync() {
    if (!isConfigured) { status('error'); return () => {}; }
    let stopped = false;
    let running = false;
    let pending = false;
    let debounceTimer = null;
    const refresh = async () => {
        if (stopped) return;
        if (running) { pending = true; return; }
        running = true;
        try {
            const before = sheetCache;
            await loadSheets({ force: true });
            if (!stopped && sheetCache !== before) notifySheets();
        }
        catch { if (!stopped) status('error'); }
        finally {
            running = false;
            if (pending && !stopped) { pending = false; refresh(); }
        }
    };
    const scheduleRefresh = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { debounceTimer = null; refresh(); }, 300);
    };
    // Other devices send a tiny "changed" broadcast after saving. We no longer subscribe to
    // postgres_changes here: that pushed the whole changed sheet (~450 KB) to every open tab.
    channel = supabase.channel('servicehub-sheets');
    channel.on('broadcast', { event: 'changed' }, scheduleRefresh).subscribe();
    refresh();
    // Safety net in case a broadcast is missed; only a version check, and only while the tab is visible.
    const interval = setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    const onVisible = () => { if (!document.hidden) scheduleRefresh(); };
    window.addEventListener('online', scheduleRefresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
        stopped = true;
        clearInterval(interval);
        if (debounceTimer) clearTimeout(debounceTimer);
        window.removeEventListener('online', scheduleRefresh);
        document.removeEventListener('visibilitychange', onVisible);
        supabase.removeChannel(channel);
        channel = null;
    };
}
