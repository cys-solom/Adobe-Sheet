// Downloads every sheet from Supabase and saves it as backups/YYYY-MM-DD.json.
// Needs Node 18+ (built-in fetch). No packages required.
//   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_KEY=... node scripts/backup.mjs
import fs from 'node:fs';
import path from 'node:path';

const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const key = (process.env.SUPABASE_KEY || '').trim();
if (!url.startsWith('https://') || !key) {
    console.error('SUPABASE_URL and SUPABASE_KEY must be set (GitHub: Settings > Secrets and variables > Actions).');
    process.exit(1);
}

async function readTable(table) {
    const response = await fetch(`${url}/rest/v1/${table}?select=*`, {
        headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' }
    });
    if (!response.ok) {
        throw new Error(`Reading ${table} failed: ${response.status} ${await response.text()}`);
    }
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error(`Unexpected response for ${table}`);
    return rows;
}

const sheets = await readTable('custom_sheets_data');
const config = await readTable('custom_sheets_config');

// Refuse to save an obviously broken backup (e.g. wrong project or blocked access).
const total = sheets.reduce((sum, row) => sum + (Array.isArray(row.records) ? row.records.length : 0), 0);
if (sheets.length === 0 || total === 0) {
    console.error('The database returned no records. Check SUPABASE_URL / SUPABASE_KEY. Nothing was saved.');
    process.exit(1);
}

const takenAt = new Date().toISOString();
const backup = {
    takenAt,
    source: url,
    summary: Object.fromEntries(sheets.map(row => [row.sheet_id, Array.isArray(row.records) ? row.records.length : 0])),
    custom_sheets_data: sheets,
    custom_sheets_config: config
};

const dir = path.resolve('backups');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${takenAt.slice(0, 10)}.json`);
fs.writeFileSync(file, JSON.stringify(backup, null, 1) + '\n');

// Read it back to make sure the file is complete and valid.
const check = JSON.parse(fs.readFileSync(file, 'utf8'));
const checkTotal = check.custom_sheets_data.reduce((sum, row) => sum + row.records.length, 0);
if (checkTotal !== total) throw new Error('Backup file verification failed');

console.log(`Saved ${path.relative(process.cwd(), file)} (${(fs.statSync(file).size / 1024).toFixed(0)} KB)`);
for (const [sheet, count] of Object.entries(backup.summary)) console.log(`  ${sheet}: ${count}`);
