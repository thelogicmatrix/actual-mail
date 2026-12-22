// The tend entrypoint, run as a process with the Actual client swapped for a stub through a
// module resolve hook (the same seam test/load-cli.test.js uses, for the same reason: no test
// switch in the money path).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/actual-mail-tend.js', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'actual-mail-tend-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
const ACCT = '00000000-0000-0000-0000-00000000000a';

const MAPPING = join(TMP, 'mapping.json');
writeFileSync(MAPPING, JSON.stringify({ '0000': ACCT, 'untracked:wise-aud': null }));

const STUB = join(TMP, 'stub-actual.mjs');
writeFileSync(STUB, `
import { appendFileSync } from 'node:fs';
const record = (line) => { if (process.env.STUB_CALLS) appendFileSync(process.env.STUB_CALLS, line + String.fromCharCode(10)); };
// Each failure carries a made-up identifier in its message, the way the real client puts the
// sync id in a download error, so a test can prove that text stays off stderr.
const fail = (what) => { throw new Error('stub: ' + what + ' failed for leaky-id-0'); };
export const init = async ({ dataDir }) => {
  record('init ' + dataDir);
  if (process.env.STUB_FAIL === 'init') fail('init');
};
export const downloadBudget = async () => {
  if (process.env.STUB_FAIL === 'schema') throw Object.assign(new Error('Could not open budget'), { code: 'invalid-schema' });
  if (process.env.STUB_FAIL === 'download') fail('download');
};
export const getPayees = async () => [{ id: 'payee-1', name: 'TEST MERCHANT' }];
export const getCategories = async () => {
  record('categories');
  return [{ id: 'cat-claims', name: 'Test Claims', group_id: 'g1' }, { id: 'c1', name: 'Test Food', group_id: 'g1' }];
};
// Anything addTransactions stored this run. tend never adds a row; the stub keeps it to prove that.
const added = [];
const existing = (accountId) => JSON.parse(process.env.STUB_EXISTING || '{}')[accountId] || [];
// Actual's cutoff: a YYYY-MM-DD string is that day; a Date (the default is now) is the PROCESS's
// local day of it, which is what the real client does (dayFromDate over date-fns format).
const pad = (n) => String(n).padStart(2, '0');
const cutoffDay = (cutoff) => {
  if (typeof cutoff === 'string') return cutoff;
  const d = cutoff ?? new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};
export const getAccountBalance = async (id, cutoff) => {
  record('balance ' + id + ' ' + (cutoff === undefined ? '(default)' : String(cutoff)));
  const day = cutoffDay(cutoff);
  if (process.env.STUB_BALANCE !== undefined) return Number(process.env.STUB_BALANCE);
  return [...existing(id), ...added].filter((t) => t.account === id && t.date <= day)
    .reduce((s, t) => s + t.amount, 0);
};
export const getTransactions = async (accountId, start, end) => {
  record('read ' + accountId + ' ' + start + ' ' + end);
  return [...existing(accountId), ...added.filter((t) => t.account === accountId && t.date >= start && t.date <= end)];
};
export const updateTransaction = async (id, fields) => {
  if (process.env.STUB_FAIL === 'update') fail('update');
  record('update ' + id + ' ' + JSON.stringify(fields));
  const row = added.find((t) => t.id === id);
  if (row) Object.assign(row, fields);
};
export const addTransactions = async (id, txns) => {
  record('add ' + id + ' ' + JSON.stringify(txns));
  for (const t of txns) {
    added.push({ ...t, account: id });
  }
};
export const sync = async () => {
  if (process.env.STUB_FAIL === 'sync') fail('sync');
  record('sync');
};
export const shutdown = async () => record('shutdown');
`);
const RESOLVE = join(TMP, 'resolve.mjs');
writeFileSync(RESOLVE, `
export async function resolve(specifier, context, next) {
  if (specifier === '@actual-app/api') return { url: ${JSON.stringify(pathToFileURL(STUB).href)}, shortCircuit: true };
  return next(specifier, context);
}
`);
const HOOKS = join(TMP, 'hooks.mjs');
writeFileSync(HOOKS, `
import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(RESOLVE).href)});
// STUB_NOW fixes the clock (ISO instant), for the timezone test; run it with TZ to pick the zone.
if (process.env.STUB_NOW) {
  const fixed = Date.parse(process.env.STUB_NOW);
  const Real = Date;
  globalThis.Date = class extends Real {
    constructor(...a) { super(...(a.length ? a : [fixed])); }
    static now() { return fixed; }
  };
}
// tend never calls Wise: the figure is the extract's, passed in ACTUAL_MAIL_WISE_BALANCE_CENTS.
// Every network call is recorded (the version probe makes one to the Actual server), so a test can
// prove none went to Wise.
globalThis.fetch = async (url) => {
  if (process.env.STUB_CALLS) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.STUB_CALLS, 'fetch ' + url + String.fromCharCode(10));
  }
  throw new Error('no network in tests');
};
`);

// Dated relative to the real today, which the bin computes itself.
const day = (offset) => new Date(Date.now() + 8 * 36e5 + offset * 864e5).toISOString().slice(0, 10);
const EXISTING = { [ACCT]: [
  // A hand-entered purchase: no imported_payee, the payee is an id the bin resolves to a name.
  { id: 'p', account: ACCT, date: day(-3), sort_order: 1, amount: -1234, category: 'c1',
    imported_id: null, payee: 'payee-1', notes: null },
  { id: 'r', account: ACCT, date: day(-2), sort_order: 2, amount: 1234, category: null,
    imported_id: 'row-r', imported_payee: 'TEST MERCHANT', payee: 'payee-1', notes: null },
] };

let n = 0;
function run(env = {}, args = []) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('ACTUAL_') || k.startsWith('STUB_')) delete base[k];
  const calls = join(TMP, `calls-${n++}.log`);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(HOOKS).href, BIN, ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...base, ACTUAL_MAIL_MAPPING: MAPPING, ACTUAL_SERVER_URL: 'http://127.0.0.1:1',
      ACTUAL_PASSWORD: 'x', ACTUAL_SYNC_ID: 'sync-id', ACTUAL_DATA_DIR: join(TMP, 'cache'),
      ACTUAL_MAIL_RECONCILED_THROUGH: day(-30), STUB_EXISTING: JSON.stringify(EXISTING),
      STUB_CALLS: calls, ...env },
  });
  return { ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

test('--help exits 0 without touching Actual', () => {
  const r = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /actual-mail-tend/);
});

const CACHE = join(TMP, 'cache');
const writes = (calls) => calls.filter((c) => /^(update|add|createPayee) /.test(c) || c === 'sync');
const initDir = (calls) => calls.find((c) => c.startsWith('init '))?.slice('init '.length);

test('a dry run reports WOULD FILE, writes nothing and does not sync', () => {
  const r = run({ ACTUAL_MAIL_DRY_RUN: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^WOULD FILE .* r under p category c1$/m);
  assert.deepEqual(writes(r.calls), []);
  assert.equal(r.stderr.trim().split('\n').at(-1),
    'tend: 1 refund(s), 0 claim(s) split, 0 notice(s), wise skipped');
});

// The client syncs a cached budget when it opens it and again at shutdown, which would upload
// changes an earlier run left pending. A fresh directory has nothing pending.
test('a dry run opens the budget in a fresh temporary directory, and removes it', () => {
  const r = run({ ACTUAL_MAIL_DRY_RUN: '1' });
  assert.equal(r.status, 0, r.stderr);
  const dir = initDir(r.calls);
  assert.ok(dir, r.calls.join('\n'));
  assert.notEqual(dir, CACHE);
  assert.ok(!dir.startsWith(CACHE), dir);
  assert.ok(!existsSync(dir), `${dir} was left behind`);
});

test('a real run opens the configured data directory', () => {
  assert.equal(initDir(run().calls), CACHE);
});

test('a real run files the refund, syncs, and keeps values off stderr', () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^REFUND .* r under p category c1$/m);
  assert.ok(r.calls.includes('update r {"category":"c1","notes":"Refund offset"}'), r.calls.join('\n'));
  assert.equal(writes(r.calls).at(-1), 'sync');
  assert.ok(!/1234|c1|TEST MERCHANT/.test(r.stderr), r.stderr);
  // Every mapped account is read, the untracked null is not, and the read reaches back far
  // enough for a purchase that predates a refund at the edge of the window.
  const reads = r.calls.filter((c) => c.startsWith('read '));
  assert.deepEqual(reads, [`read ${ACCT} ${day(-120)} ${day(0)}`]);
});

test('nothing to file: no write and no sync', () => {
  const r = run({ STUB_EXISTING: '{}' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writes(r.calls), []);
  assert.match(r.stderr, /tend: 0 refund\(s\)/);
});

// The client puts identifiers such as the sync id in its error messages, and stderr becomes an
// alert body. Each step's failure is named on stderr, with the raw message on stdout.
for (const [fault, step] of [['init', 'start the Actual client'], ['download', 'download the budget'],
  ['update', 'write a change']]) {
  test(`an Actual failure to ${step} is named on stderr, its detail on stdout, exit 1`, () => {
    const r = run({ STUB_FAIL: fault });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stderr.trim().split('\n').at(-1),
      `actual-mail: tend could not ${step}, the detail is on stdout`);
    assert.ok(!/leaky-id-0/.test(r.stderr), r.stderr);
    assert.match(r.stdout, /leaky-id-0/);
  });
}

test('a dry run that fails still removes its temporary directory', () => {
  const r = run({ ACTUAL_MAIL_DRY_RUN: '1', STUB_FAIL: 'download' });
  assert.equal(r.status, 1);
  assert.ok(!existsSync(initDir(r.calls)));
});

test('a budget on a newer schema gets the composed refusal, exit 1', () => {
  const r = run({ STUB_FAIL: 'schema' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^actual-mail: the budget uses a newer schema/m);
  assert.ok(r.calls.includes('shutdown'));
});

test('a real run with no floor is refused before Actual is opened', () => {
  const r = run({ ACTUAL_MAIL_RECONCILED_THROUGH: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ACTUAL_MAIL_RECONCILED_THROUGH is not set/);
  assert.deepEqual(r.calls, []);
});

// --- the claims pass ---------------------------------------------------------------------------
// A claimed spend and the payout that repays it, claimed 10 cents above the spend.
const CLAIMS = { [ACCT]: [
  { id: 's1', account: ACCT, date: day(-10), sort_order: 1, amount: -3170, category: 'c1',
    imported_id: 'row-s1', imported_payee: 'TEST SHOP', notes: 'CLM901 claimed 31.80' },
  { id: 'po', account: ACCT, date: day(-1), sort_order: 2, amount: 3180, category: null,
    imported_id: 'row-po', imported_payee: 'TEST PAYER PTE LTD', notes: null },
] };
const claimEnv = (over = {}) => ({ STUB_EXISTING: JSON.stringify(CLAIMS),
  ACTUAL_MAIL_CLAIM_PAYER: 'Test Payer Pte Ltd', ACTUAL_MAIL_CLAIMS_CATEGORY: 'test claims', ...over });

test('a real run splits a claim payout, marks the claim paid, syncs, keeps values off stderr', () => {
  const r = run(claimEnv());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CLAIM SPLIT .* po split: /m);
  const w = writes(r.calls);
  assert.deepEqual(w, [
    'update po {"subtransactions":[{"amount":3170,"category":"c1","notes":"Refund offset CLM901"},'
      + '{"amount":10,"category":"cat-claims","notes":"CLM901 claimed 31.80 vs 31.70 spent"}]}',
    'update s1 {"notes":"CLM901 claimed 31.80; paid ' + day(-1) + '"}',
    'sync',
  ]);
  assert.equal(r.stderr.trim().split('\n').at(-1),
    'tend: 0 refund(s), 1 claim(s) split, 0 notice(s), wise skipped');
  assert.ok(!/3170|3180|31\.80|TEST PAYER|cat-claims|CLM901/i.test(r.stderr), r.stderr);
});

test('a dry run reports WOULD SPLIT and writes nothing', () => {
  const r = run(claimEnv({ ACTUAL_MAIL_DRY_RUN: '1' }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^WOULD SPLIT .* po split: /m);
  assert.deepEqual(writes(r.calls), []);
  assert.match(r.stderr, /1 claim\(s\) split/);
});

test('a claims category that names nothing leaves the payout, with a notice', () => {
  const r = run(claimEnv({ ACTUAL_MAIL_CLAIMS_CATEGORY: 'no such category' }));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writes(r.calls), []);
  assert.match(r.stderr, /^notice: claim payout left for you \(no claims category\)$/m);
  assert.equal(r.stderr.trim().split('\n').at(-1),
    'tend: 0 refund(s), 0 claim(s) split, 1 notice(s), wise skipped');
});

test('no claim payer: the pass is skipped and the categories are not read', () => {
  const r = run(claimEnv({ ACTUAL_MAIL_CLAIM_PAYER: '' }));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.includes('categories'), r.calls.join('\n'));
  assert.ok(!r.stdout.includes('SPLIT'), r.stdout);
});

// --- the balance check (--balance, the sweep only) --------------------------------------------
const WISE_ACCT = '00000000-0000-0000-0000-00000000000b';
const MAPPING_WISE = join(TMP, 'mapping-wise.json');
writeFileSync(MAPPING_WISE, JSON.stringify({ '0000': ACCT, 'wise-sgd': WISE_ACCT }));
const WISE_TXNS = { [WISE_ACCT]: [
  { id: 'hand-1', account: WISE_ACCT, date: day(-5), sort_order: 1, amount: -777, category: 'c1',
    imported_id: null, payee: 'payee-1', notes: null },
  { id: 'imp-1', account: WISE_ACCT, date: day(-4), sort_order: 2, amount: -100, category: 'c1',
    imported_id: 'row-w', imported_payee: 'TEST MERCHANT', notes: null },
] };
// Wise held 50.50 at the extract (run.sh passes the figure); Actual's balance is set per test.
const balanceEnv = (over = {}) => ({ ACTUAL_MAIL_MAPPING: MAPPING_WISE, STUB_EXISTING: JSON.stringify(WISE_TXNS),
  ACTUAL_MAIL_WISE_BALANCE_CENTS: '5050', STUB_BALANCE: '5050', ...over });
const lastLine = (r) => r.stderr.trim().split('\n').at(-1);

test('--balance with equal balances: wise ok, no write', () => {
  const r = run(balanceEnv(), ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.includes(`balance ${WISE_ACCT} ${day(0)}`), r.calls.join('\n'));
  assert.deepEqual(writes(r.calls), []);
  assert.equal(lastLine(r), 'tend: 0 refund(s), 0 claim(s) split, 0 notice(s), wise ok');
});

// Alert only: any gap, a cent or many dollars, is a plain notice with no amounts, the figures and
// the likely rows on stdout, and no write and no sync. The S$1.00 auto-correction was withdrawn.
for (const [label, balance] of [['of one cent', '5049'], ['under S$1', '5000'], ['over S$1', '4000']]) {
  test(`--balance with a gap ${label}: wise off, one plain notice, the hand entries listed, nothing written`, () => {
    const r = run(balanceEnv({ STUB_BALANCE: balance }), ['--balance']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(writes(r.calls), []);
    assert.match(r.stderr,
      /^notice: Wise balance differs from Actual, the likely rows are listed on the host$/m);
    assert.match(r.stdout, /^WISE OFF /m);
    assert.match(r.stdout, /^UNIMPORTED .* hand-1\b/m);
    assert.ok(!/imp-1/.test(r.stdout.split('\n').filter((l) => l.startsWith('UNIMPORTED')).join('\n')));
    assert.equal(lastLine(r), 'tend: 0 refund(s), 0 claim(s) split, 1 notice(s), wise off');
    assert.ok(!/hand-1|777|50\.50|5050|\d+\.\d\d/.test(r.stderr), r.stderr);
  });
}

test('--balance dry run with a gap: the same notice, nothing written', () => {
  const r = run(balanceEnv({ STUB_BALANCE: '5000', ACTUAL_MAIL_DRY_RUN: '1' }), ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writes(r.calls), []);
  assert.ok(!/ADJUST/.test(r.stdout), r.stdout);
  assert.match(lastLine(r), /1 notice\(s\), wise off$/);
});

// No setting can bring a write back: the old category setting is ignored.
test('--balance with the old ACTUAL_MAIL_ADJUST_CATEGORY set still writes nothing', () => {
  const r = run(balanceEnv({ STUB_BALANCE: '5000', ACTUAL_MAIL_ADJUST_CATEGORY: 'Test Food' }), ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(writes(r.calls), []);
  assert.ok(!r.calls.includes('categories'), 'no category is resolved for it');
  assert.match(lastLine(r), /wise off$/);
});

// The extract's Wise source failed, or printed no balance: run.sh passes nothing, and tend says
// the check did not happen rather than fetching a newer figure of its own.
for (const [label, value] of [['absent', undefined], ['empty', ''], ['not a number', '12.5']]) {
  test(`--balance with the Wise figure ${label}: wise unknown with a notice, no write, no Wise call`, () => {
    const env = balanceEnv({ STUB_BALANCE: '5000' });
    if (value === undefined) delete env.ACTUAL_MAIL_WISE_BALANCE_CENTS;
    else env.ACTUAL_MAIL_WISE_BALANCE_CENTS = value;
    const r = run(env, ['--balance']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(writes(r.calls), []);
    assert.ok(!r.calls.some((c) => /^fetch .*transferwise/.test(c)), r.calls.join('\n'));
    assert.match(r.stderr, /^notice: Wise balance could not be checked$/m);
    assert.equal(lastLine(r), 'tend: 0 refund(s), 0 claim(s) split, 1 notice(s), wise unknown');
  });
}

test('--balance compares the figure it was given, without calling Wise', () => {
  const r = run(balanceEnv({ ACTUAL_MAIL_WISE_BALANCE_CENTS: '5000', STUB_BALANCE: '5000' }), ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => /^fetch .*transferwise/.test(c)), r.calls.join('\n'));
  assert.equal(lastLine(r), 'tend: 0 refund(s), 0 claim(s) split, 0 notice(s), wise ok');
});

test('--balance with no wise-sgd in the mapping: wise unknown, with a notice', () => {
  const r = run({ ACTUAL_MAIL_WISE_BALANCE_CENTS: '100' }, ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^notice: Wise balance not checked/m);
  assert.match(lastLine(r), /1 notice\(s\), wise unknown$/);
  assert.ok(!r.calls.some((c) => c.startsWith('balance ')));
});

test('without --balance the Wise balance is not read: wise skipped', () => {
  const r = run(balanceEnv());
  assert.ok(!r.calls.some((c) => c.startsWith('balance ')));
  assert.match(lastLine(r), /wise skipped$/);
});

// --- the Singapore today ---------------------------------------------------------------------

// The sweep runs at 06:30 in Singapore on a UTC host, where Actual's default cutoff (the process's
// local day) is still yesterday, so a row dated the Singapore today was left out of the balance.
test('--balance at 06:30 Singapore time on a UTC host counts the rows dated the Singapore today', () => {
  const rows = { [WISE_ACCT]: [
    { id: 'w-old', account: WISE_ACCT, date: '2026-03-01', sort_order: 1, amount: 5000, category: 'c1',
      imported_id: 'row-a', imported_payee: 'TEST MERCHANT', notes: null },
    { id: 'w-today', account: WISE_ACCT, date: '2026-03-02', sort_order: 2, amount: 50, category: 'c1',
      imported_id: 'row-b', imported_payee: 'TEST MERCHANT', notes: null },
  ] };
  const env = balanceEnv({ STUB_EXISTING: JSON.stringify(rows), STUB_NOW: '2026-03-01T22:30:00Z',
    TZ: 'UTC', ACTUAL_MAIL_RECONCILED_THROUGH: '2026-01-31' });
  delete env.STUB_BALANCE;
  const r = run(env, ['--balance']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastLine(r), 'tend: 0 refund(s), 0 claim(s) split, 0 notice(s), wise ok');
  assert.ok(r.calls.includes(`balance ${WISE_ACCT} 2026-03-02`), r.calls.join('\n'));
  assert.deepEqual(writes(r.calls), []);
});

// The parser's message quotes the input, and mapping.json holds account ids. stderr is the alert
// body, so it gets the fixed line and the parser's text goes to stdout.
test('a mapping that is not JSON: a fixed line on stderr, the parser detail on stdout', () => {
  const bad = join(TMP, 'mapping-bad.json');
  writeFileSync(bad, '{"0000": leaky-account-9}');
  const r = run({ ACTUAL_MAIL_MAPPING: bad });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'actual-mail: mapping.json is not valid JSON, the detail is on stdout');
  assert.match(r.stdout, /not valid JSON/);
  assert.deepEqual(r.calls, []);
});
