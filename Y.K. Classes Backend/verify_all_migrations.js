import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getSupabaseAdmin } from './shared/supabaseAdmin.js';

const supabase = getSupabaseAdmin();
const MIGRATIONS_DIR = path.join(process.cwd(), 'supabase', 'migrations');

async function testRpc(rpcName) {
  const { data, error } = await supabase.rpc(rpcName, {});
  if (!error) return true;
  // If error says function does not exist / could not find
  if (error.message.includes('Could not find the function') || 
     (error.message.includes('function') && error.message.includes('does not exist'))) {
    return false;
  }
  // Any parameter error or logic error means the function DEFINITELY exists in DB
  return true;
}

async function testTable(table) {
  const { data, error } = await supabase.from(table).select('*').limit(1);
  if (!error) return true;
  if (error.message.includes('Could not find the table') || 
     (error.message.includes('relation') && error.message.includes('does not exist'))) {
    return false;
  }
  return true;
}

async function testColumn(table, column) {
  const { data, error } = await supabase.from(table).select(column).limit(1);
  if (!error) return true;
  if (error.message.includes('column') && error.message.includes('does not exist') ||
      error.message.includes('Could not find the') && error.message.includes('column')) {
    return false;
  }
  if (error.message.includes('Could not find the table')) {
    return false;
  }
  return true;
}

async function verify() {
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  console.log(`Analyzing ${files.length} migration files against live Supabase database...\n`);

  const results = [];

  for (const file of files) {
    const content = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    
    // Find public functions
    const fnMatches = [...content.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.([a-zA-Z0-9_]+)/gi)];
    const publicFunctions = [...new Set(fnMatches.map(m => m[1]))];

    // Find public tables
    const tableMatches = [...content.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-zA-Z0-9_]+)/gi)]
      .map(m => m[1])
      .filter(t => !['private', 'auth', 'storage'].includes(t.toLowerCase()));
    const publicTables = [...new Set(tableMatches)];

    // Find added columns on public tables
    const colMatches = [...content.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?(?:public\.)?([a-zA-Z0-9_]+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)/gi)];
    const addedColumns = colMatches.map(m => ({ table: m[1], column: m[2] }));

    const checks = [];

    for (const fn of publicFunctions) {
      checks.push({ type: 'RPC', name: `public.${fn}`, run: () => testRpc(fn) });
    }
    for (const tbl of publicTables) {
      checks.push({ type: 'TABLE', name: `public.${tbl}`, run: () => testTable(tbl) });
    }
    for (const col of addedColumns) {
      checks.push({ type: 'COLUMN', name: `${col.table}.${col.column}`, run: () => testColumn(col.table, col.column) });
    }

    if (checks.length === 0) {
      // Internal or private schema updates
      results.push({ file, status: 'SKIPPED_INTERNAL', details: 'Private schema or data-only migration' });
      continue;
    }

    let passed = 0;
    const failures = [];
    for (const c of checks) {
      try {
        const ok = await c.run();
        if (ok) passed++;
        else failures.push(`${c.type} ${c.name}`);
      } catch (err) {
        failures.push(`${c.type} ${c.name} (${err.message})`);
      }
    }

    if (passed === checks.length) {
      results.push({ file, status: 'APPLIED', passed, total: checks.length });
    } else if (passed > 0) {
      results.push({ file, status: 'PARTIAL', passed, total: checks.length, failures });
    } else {
      results.push({ file, status: 'PENDING', passed: 0, total: checks.length, failures });
    }
  }

  console.log('--------------------------------------------------------------------------------');
  console.log('MIGRATION STATUS REPORT');
  console.log('--------------------------------------------------------------------------------');
  
  const applied = results.filter(r => r.status === 'APPLIED');
  const partial = results.filter(r => r.status === 'PARTIAL');
  const pending = results.filter(r => r.status === 'PENDING');
  const internal = results.filter(r => r.status === 'SKIPPED_INTERNAL');

  for (const r of results) {
    const icon = r.status === 'APPLIED' ? '✅' : r.status === 'PARTIAL' ? '⚠️' : r.status === 'PENDING' ? '❌' : 'ℹ️';
    const note = r.status === 'APPLIED' ? `(${r.passed}/${r.total} objects verified)` :
                 r.status === 'PARTIAL' ? `(${r.passed}/${r.total} objects: missing ${r.failures.join(', ')})` :
                 r.status === 'PENDING' ? `(MISSING: ${r.failures.join(', ')})` :
                 `(${r.details})`;
    console.log(`${icon} [${r.status.padEnd(7)}] ${r.file.padEnd(58)} ${note}`);
  }

  console.log('\n================================================================================');
  console.log(`SUMMARY: Total: ${results.length} | Applied: ${applied.length} | Partial: ${partial.length} | Pending: ${pending.length} | Internal: ${internal.length}`);
  console.log('================================================================================');

  fs.writeFileSync('migration_audit_report.json', JSON.stringify({ summary: { total: results.length, applied: applied.length, partial: partial.length, pending: pending.length, internal: internal.length }, results }, null, 2));
}

verify().catch(console.error);
