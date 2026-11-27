// Works out the smallest safe change between two versions of a sheet so the app can send
// only the changed records instead of the whole sheet.
//
// Returns null whenever the result of applying the patch could differ from simply
// uploading `nextRecords` (missing/duplicate ids, reordered rows, new rows not at the top).
// The caller then falls back to uploading the full sheet, exactly like before.

const recordId = (record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    const id = record.id;
    if (id === undefined || id === null) return null;
    const key = String(id);
    return key === '' ? null : key;
};

const collectIds = (records) => {
    const ids = [];
    const seen = new Set();
    for (const record of records) {
        const id = recordId(record);
        if (id === null || seen.has(id)) return null;
        seen.add(id);
        ids.push(id);
    }
    return { ids, seen };
};

export function computeSheetPatch(previousRecords, nextRecords) {
    if (!Array.isArray(previousRecords) || !Array.isArray(nextRecords)) return null;

    const previous = collectIds(previousRecords);
    const next = collectIds(nextRecords);
    if (!previous || !next) return null;

    // New rows must all be at the top, before any existing row.
    let firstExisting = 0;
    while (firstExisting < next.ids.length && !previous.seen.has(next.ids[firstExisting])) firstExisting += 1;
    const added = nextRecords.slice(0, firstExisting);
    const rest = nextRecords.slice(firstExisting);
    const restIds = next.ids.slice(firstExisting);
    if (restIds.some(id => !previous.seen.has(id))) return null;

    // Existing rows must keep their relative order.
    const keptPreviousIds = previous.ids.filter(id => next.seen.has(id));
    if (keptPreviousIds.length !== restIds.length) return null;
    for (let i = 0; i < restIds.length; i += 1) {
        if (keptPreviousIds[i] !== restIds[i]) return null;
    }

    const previousById = new Map(previousRecords.map(record => [recordId(record), record]));
    const changed = rest.filter((record, i) => JSON.stringify(record) !== JSON.stringify(previousById.get(restIds[i])));
    const deleted = previous.ids.filter(id => !next.seen.has(id));

    return { new: added, changed, delete: deleted };
}

export const isEmptyPatch = (patch) => Boolean(patch)
    && patch.new.length === 0 && patch.changed.length === 0 && patch.delete.length === 0;

// Applies a patch the same way the database function does (used to double-check patches).
export function applySheetPatch(currentRecords, patch) {
    const replacements = new Map([...patch.new, ...patch.changed].map(record => [String(record.id), record]));
    const deleted = new Set(patch.delete.map(String));
    const currentIds = new Set(currentRecords.map(record => String(record?.id ?? '')));
    const added = patch.new.filter(record => !currentIds.has(String(record.id)));
    const kept = currentRecords
        .filter(record => !deleted.has(String(record?.id ?? '')))
        .map(record => replacements.get(String(record?.id ?? '')) || record);
    return [...added, ...kept];
}
