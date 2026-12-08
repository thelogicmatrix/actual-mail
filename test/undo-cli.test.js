import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// actual-mail-undo end to end against a stubbed Actual client (#10). The stub serves STUB_EXISTING
// per account and records each deletion in STUB_DELETES, so a test can prove exactly which rows
// --apply removed and that a listing removes none.
const BIN = fileURLToPath(new URL('../bin/actual-mail-undo.js', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'actual-mail-undo-'));
const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';
const MAPPING = join(TMP, 'mapping.json');
writeFileSync(MAPPING, JSON.stringify({ '0000': A, 'pot:Savings': B }));

const STUB = join(TMP, 'stub-actual.mjs');
writeFileSync(STUB, `
import { appendFileSync } from 'node:fs';
export const init = async () => {};
export const downloadBudget = async () => {};
export const getTransactions = async (accountId) => JSON.parse(process.env.STUB_EXISTING || '{}')[accountId] || [];
export const deleteTransaction = async (id) => appendFileSync(process.env.STUB_DELETES, id + String.fromCharCode(10));
export const sync = async () => { if (process.env.STUB_SYNC_FAIL === '1') throw new Error('stub: sync rejected'); };
export const shutdown = async () => {};
`);
const RESOLVE = join(TMP, 'resolve.mjs');
writeFileSync(RESOLVE, `export async function resolve(s, c, next) {
  if (s === '@actual-app/api') return { url: ${JSON.stringify(pathToFileURL(STUB).href)}, shortCircuit: true };
  return next(s, c);
}`);
const HOOKS = join(TMP, 'hooks.mjs');
writeFileSync(HOOKS, `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(RESOLVE).href)});`);

const MANIFEST = [
  '2026-11-25 a1 txn-1',
  '2026-11-26 b2+c3 txn-2 mir-2',
  '2026-11-27 d4',
  '2026-11-27 e5 txn-5',
].join('\n');
const EXISTING = {
  [A]: [
    { id: 'txn-1', account: A, imported_id: 'a1', date: '2026-11-25', amount: -100 },
    { id: 'txn-2', account: A, imported_id: 'b2+c3', date: '2026-11-26', amount: -500, transfer_id: 'mir-2' },
    { id: 'old-4', account: A, imported_id: 'd4', date: '2026-11-27', amount: -40 },
    { id: 'txn-5', account: A, imported_id: 'e5', date: '2026-11-27', amount: -50, reconciled: true },
  ],
  [B]: [{ id: 'mir-2', account: B, imported_id: null, date: '2026-11-26', amount: 500, transfer_id: 'txn-2' }],
};

function run(args, env = {}) {
  const deletes = join(TMP, `deletes-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(deletes, '');
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ACTUAL_')));
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(HOOKS).href, BIN, ...args], {
    input: MANIFEST, encoding: 'utf8', timeout: 30000,
    env: { ...base, ACTUAL_SERVER_URL: 'http://127.0.0.1:1', ACTUAL_PASSWORD: 'x', ACTUAL_SYNC_ID: 'x',
      ACTUAL_MAIL_MAPPING: MAPPING, ACTUAL_DATA_DIR: join(TMP, 'cache'), ACTUAL_MAIL_RECONCILED_THROUGH: '2026-11-01',
      STUB_EXISTING: JSON.stringify(EXISTING), STUB_DELETES: deletes, ...env },
  });
  return { ...r, deleted: readFileSync(deletes, 'utf8').split('\n').filter(Boolean) };
}

test('without --apply nothing is deleted, and the list says what --apply would remove', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.deleted, []);
  assert.match(r.stdout, /^DELETE .*txn-1$/m);
  assert.match(r.stdout, /^DELETE .*txn-2$/m);
  assert.match(r.stdout, /^CHECK .*txn-5 +\(reconciled\)$/m);
  assert.match(r.stdout, /^OPEN .*old-4 .*no Actual id/m);
  assert.match(r.stderr, /Nothing was deleted \(pass --apply\)/);
});

test('--apply deletes the recorded rows, one leg per transfer, never a line matched by imported_id', () => {
  const r = run(['--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.deleted, ['txn-1', 'txn-2']);
  assert.match(r.stdout, /^DELETED .*txn-1$/m);
  assert.match(r.stderr, /2 deleted, 1 to check, 1 open by hand/);
});

test('--apply fails loudly when the sync after deleting is rejected', () => {
  const r = run(['--apply'], { STUB_SYNC_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sync rejected.*run again without --apply/);
});
