// The loader entrypoint had no behavioural test of any kind: `grep -rn 'actual-mail-load' test/`
// returned one hit and it was `docker run --help`, and scripts/test-run-sh.sh stubs the binary
// out entirely. Four fixes in that file are each documented as preventing a silent money loss —
// the sync before the success line, the stdin validator, the FX_MARKUP bounds, the reconciliation
// floor guard — and nothing pinned any of them. These run the real binary.
//
// Everything here that stops at a validation exits before api.init, so it needs no server. The
// two cases that must run the whole thing swap the Actual client for a stub through a module
// resolve hook (see STUB below); the alternative was a test seam in the money path itself, which
// is an env-controlled `import()` in a tool that writes to a real budget.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/actual-mail-load.js', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'actual-mail-load-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// Carries a LIVE no-inbound-alert licence, not just a complete account list: the four-digit shape
// test below has a happy path, and without a valid licence here nothing would fail if that test
// started rejecting one. 'a complete mapping says nothing about licences' passed vacuously before
// this key existed, because there was no licence in the file to say anything about.
const MAPPING = join(TMP, 'mapping.json');
writeFileSync(MAPPING, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  card: '00000000-0000-0000-0000-00000000000b',
  'no-inbound-alert:0000': '00000000-0000-0000-0000-00000000000a',
}));

// A mapping deliberately missing the row's account, for the leak test below. Kept separate so
// the main MAPPING stays complete for every other test. The account placeholder is all-zeros
// throughout, per the convention in scripts/scan-pii.js: any other four-digit literal is
// indistinguishable from a real account number to the gate, and rightly trips it.
const MAPPING_EMPTY = join(TMP, 'mapping-empty.json');
writeFileSync(MAPPING_EMPTY, JSON.stringify({
  card: '00000000-0000-0000-0000-00000000000b',
}));

// A `no-inbound-alert:` licence whose bare account key is absent. loadRows resolves a
// payee-named account through the ordinary key first, so this licence can never fire: the entry
// looks live in the file and silently does nothing.
// An `untracked:` source account WITHOUT an ordinary key for it. That is the shape the
// completeness check has to learn: the row's account is genuinely absent from the mapping, and
// before this it exited 1 naming a key the operator deliberately did not write.
const MAPPING_UNTRACKED = join(TMP, 'mapping-untracked.json');
writeFileSync(MAPPING_UNTRACKED, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  card: '00000000-0000-0000-0000-00000000000b',
  'no-inbound-alert:0000': '00000000-0000-0000-0000-00000000000a',
  'untracked:wise-aud': null,
}));

// A one-character slip in the prefix. The ordinary `wise-aud` key is still present — the state
// the README recommends — so without a guard the row imports, takes the FX path and invents an
// SGD debit, with the run reporting success. There is no fuzzy match for this; what makes it
// catchable is that the mapping has exactly four legal prefixes and this is not one of them.
const MAPPING_TYPO_PREFIX = join(TMP, 'mapping-typo-prefix.json');
writeFileSync(MAPPING_TYPO_PREFIX, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  'wise-aud': '00000000-0000-0000-0000-00000000000c',
  'untraked:wise-aud': null,
}));

// An `untracked:` key carrying an account id instead of null. The row is still set aside, so the
// value is load-bearing for nothing except the dedupe read, where it makes the loader ask Actual
// for the transactions of an account that need not exist.
const MAPPING_UNTRACKED_VALUE = join(TMP, 'mapping-untracked-value.json');
writeFileSync(MAPPING_UNTRACKED_VALUE, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  'untracked:wise-aud': '00000000-0000-0000-0000-00000000000c',
}));

// `untracked:` over a pot target. splitUntracked matches a row's source account only, so this
// key can never fire and excludes nothing — and a pot move is two-sided anyway, so wanting to
// exclude one side of it is already a contradiction.
const MAPPING_UNTRACKED_POT = join(TMP, 'mapping-untracked-pot.json');
writeFileSync(MAPPING_UNTRACKED_POT, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  'pot:Buffer': '00000000-0000-0000-0000-00000000000d',
  'untracked:pot:Buffer': null,
}));

// An `untracked:` key beside the ordinary key for the same account. "The licence beats the
// ordinary key" was the original design and it is not enough: `namedAccount` resolves a payee
// through `mapping[<four digits>]` and never consults the licence, so the account stays a legal
// TARGET for an invented transfer leg even though its own rows are being set aside.
const MAPPING_UNTRACKED_COEXIST = join(TMP, 'mapping-untracked-coexist.json');
writeFileSync(MAPPING_UNTRACKED_COEXIST, JSON.stringify({
  '0000': '00000000-0000-0000-0000-00000000000a',
  'untracked:0000': null,
}));

const MAPPING_ORPHAN_LICENCE = join(TMP, 'mapping-orphan-licence.json');
writeFileSync(MAPPING_ORPHAN_LICENCE, JSON.stringify({
  card: '00000000-0000-0000-0000-00000000000b',
  'no-inbound-alert:0000': '00000000-0000-0000-0000-00000000000a',
}));

// The other inert shape, and the one a presence test cannot see. `namedAccount` only ever returns
// a four-digit group, so a licence over a named key is unreachable even though the key is mapped.
const MAPPING_NAMED_LICENCE = join(TMP, 'mapping-named-licence.json');
writeFileSync(MAPPING_NAMED_LICENCE, JSON.stringify({
  card: '00000000-0000-0000-0000-00000000000b',
  main: '00000000-0000-0000-0000-00000000000a',
  'no-inbound-alert:main': '00000000-0000-0000-0000-00000000000a',
}));

// A valid row, dated well after any floor these tests set.
const ROW = {
  id: 'row-1', source: 'trust', account: '0000', date: '2026-07-28T07:24:00+08:00',
  amount: '-3.18', currency: 'SGD', payee: 'TEST MERCHANT SG', type: 'card', raw_ref: '<a@b>',
};

// --- the Actual client, stubbed through a resolve hook ---------------------------------
const STUB = join(TMP, 'stub-actual.mjs');
writeFileSync(STUB, `
// STUB_INIT_LOG records the data directory each run opened.
export const init = async ({ dataDir }) => {
  if (process.env.STUB_INIT_LOG) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.STUB_INIT_LOG, dataDir + String.fromCharCode(10));
  }
};
// STUB_DOWNLOAD_FAIL drives the two download-failure paths: a budget on a newer schema, and any
// other error. STUB_SHUTDOWN_MARK makes shutdown announce itself on stderr, so a test can see
// the order of the refusal and the shutdown; STUB_SHUTDOWN_FAIL makes it throw.
export const downloadBudget = async () => {
  if (process.env.STUB_DOWNLOAD_FAIL === 'schema') {
    throw Object.assign(new Error('Could not open budget'), { code: 'invalid-schema' });
  }
  if (process.env.STUB_DOWNLOAD_FAIL === 'other') throw new Error('stub: download rejected');
};
// Transfer payees for the two mapped accounts, so a pair can actually be booked. Without them
// the loader refuses with "no transfer payee", which is correct but means no test here could
// ever reach the transfer path at all.
export const getPayees = async () => [
  { id: 'xfer-a', name: 'A', transfer_acct: '00000000-0000-0000-0000-00000000000a' },
  { id: 'xfer-b', name: 'B', transfer_acct: '00000000-0000-0000-0000-00000000000b' },
  // The payee a balance correction row carries.
  { id: 'payee-adj', name: 'Balance adjustment' },
];
// Seeded with what the budget already holds, so a test can drive the relink path: a pair whose
// counterpart is already a transaction. STUB_DELETES records every deletion, which is how the
// dry-run test proves a rehearsal deletes nothing.
export const getTransactions = async (accountId) =>
  JSON.parse(process.env.STUB_EXISTING || '{}')[accountId] || [];
// STUB_ADD_FAIL names one account whose write throws, so a run can fail after an earlier
// account's rows were already accepted.
export const addTransactions = async (id, txns) => {
  if (process.env.STUB_ADD_FAIL === id) throw new Error('stub: write rejected');
  return txns.map((t) => t.imported_id);
};
export const updateTransaction = async (id, fields) => {
  if (process.env.STUB_UPDATES) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.STUB_UPDATES, id + ':' + JSON.stringify(fields) + String.fromCharCode(10));
  }
};
export const deleteTransaction = async (id) => {
  if (process.env.STUB_DELETES) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.STUB_DELETES, id + String.fromCharCode(10));
  }
};
export const sync = async () => {
  if (process.env.STUB_SYNC_FAIL === '1') throw new Error('stub: sync rejected');
};
export const shutdown = async () => {
  if (process.env.STUB_SHUTDOWN_MARK === '1') process.stderr.write('stub: shutdown' + String.fromCharCode(10));
  if (process.env.STUB_SHUTDOWN_FAIL === '1') throw new Error('stub: shutdown rejected');
};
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
`);

// Base env is built by deletion, not by spreading process.env wholesale: a BASE_CURRENCY or an
// FX_MARKUP exported in the shell running `npm test` would otherwise change what these assert.
function run(lines, env = {}, { stub = false } = {}, spawnImpl = spawnSync) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) {
    // SINK_ too: a SINK_URL exported in the shell would have every real-run test post to it.
    if (k.startsWith('ACTUAL_') || k.startsWith('SINK_') || k === 'FX_MARKUP' || k === 'BASE_CURRENCY'
      || k === 'STUB_SYNC_FAIL') {
      delete base[k];
    }
  }
  const input = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
  // A file:// URL, not the bare path: --import goes through the ESM loader, which reads
  // `C:\...` as protocol "c:".
  return spawnImpl(process.execPath, [...(stub ? ['--import', pathToFileURL(HOOKS).href] : []), BIN], {
    input,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...base,
      ACTUAL_MAIL_MAPPING: MAPPING,
      ACTUAL_SERVER_URL: 'http://127.0.0.1:1',
      ACTUAL_PASSWORD: 'server-pw',
      ACTUAL_SYNC_ID: 'sync-id',
      ACTUAL_BUDGET_PASSWORD: 'budget-pw',
      ACTUAL_DATA_DIR: join(TMP, 'cache'),
      ACTUAL_MAIL_DRY_RUN: '1',
      UP_START_DATE: '2026-07-01',
      ...env,
    },
  });
}

// --- the stdin validator ---------------------------------------------------------------
//
// stdin is a trust boundary: the README invites these rows through other tools and a
// hand-edited archive is an expected path.

test('a line that is not JSON names its line number and says what to do', () => {
  const r = run([ROW, 'id,source,account', ROW]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stdin line 2 is not JSON/);
  assert.match(r.stderr, /--format jsonl/);
});

test('a missing required field names the line and the field', () => {
  const { amount, ...noAmount } = ROW;
  const r = run([ROW, noAmount]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stdin line 2: "amount" is missing or empty/);
});

test('an empty id is refused — it can never be in the dedupe set', () => {
  const r = run([{ ...ROW, id: '' }]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stdin line 1: "id" is missing or empty/);
});

test('a thousands-separated amount is refused, and the VALUE stays off stderr', () => {
  // `1,234.56` reached toMinorUnits as NaN and was written as `amount: null` while the run
  // reported success. The value is transaction data and run.sh pipes stderr into a webhook, so
  // stderr names the line and stdout carries the number.
  const r = run([{ ...ROW, amount: '1,234.56' }]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stdin line 1: amount is not a plain decimal string/);
  assert.ok(!r.stderr.includes('1,234.56'), 'an amount must not reach the alert body');
  assert.match(r.stdout, /1,234\.56/);
});

test('an unparseable date is refused, and the value stays off stderr', () => {
  const r = run([{ ...ROW, date: '28 Jul 2026 lunchtime' }]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stdin line 1: date is not a valid timestamp/);
  assert.ok(!r.stderr.includes('lunchtime'));
  assert.match(r.stdout, /lunchtime/);
});

test('empty stdin is success, not failure — most hours have no transactions', () => {
  const r = run([]);
  assert.equal(r.status, 0);
});

// --- the mapping ------------------------------------------------------------------------

test('a missing mapping key is counted on stderr and named only on stdout', () => {
  // The keys are a card's last four digits and the user's own pot name, straight out of the
  // alert email, and run.sh ships this stderr into a Discord webhook body. This is the ordinary
  // first-week failure — a new pot, an unmapped account — so it is the leak that would happen.
  const r = run([
    { ...ROW, id: 'r1', account: '0000' },
    { ...ROW, id: 'r2', type: 'pot_transfer', payee: 'Holiday Pot' },
  ], { ACTUAL_MAIL_MAPPING: MAPPING_EMPTY });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /missing 2 key\(s\)/);
  assert.ok(!r.stderr.includes('0000'), 'account digits must not reach the alert body');
  assert.ok(!r.stderr.includes('Holiday Pot'), 'a pot name must not reach the alert body');
  assert.match(r.stdout, /0000/);
  assert.match(r.stdout, /pot:Holiday Pot/);
});

test('an inert no-inbound-alert licence warns, names its key only on stdout, and still imports', () => {
  // Adding `no-inbound-alert:<key>` without `<key>` itself leaves the licence unreachable, so
  // transfers into that account quietly stop being detected while every run reports healthy.
  // It warns rather than refusing: an inert licence loses a link, not money, and stopping the
  // run would cost real imports. Same leak rule as the missing-key check above — the key is
  // account digits, so it goes to stdout only.
  const r = run([{ ...ROW, account: 'card' }], {
    ACTUAL_MAIL_MAPPING: MAPPING_ORPHAN_LICENCE,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  // stderr only. "1 inert" is the stdout wording, so an alternation over the two used to pass on
  // a branch that could never match and would have survived the stderr line being deleted.
  assert.match(r.stderr, /not a four-digit key in the mapping/);
  assert.ok(!r.stderr.includes('0000'), 'account digits must not reach the alert body');
  assert.match(r.stdout, /no-inbound-alert:0000/);
  assert.match(r.stderr, /1 row\(s\)/, 'the run still imports');
});

test('a no-inbound-alert licence over a named key is inert too, and warns', () => {
  // The case a presence test cannot catch: `main` is mapped, so the key is there, but a payee
  // names an account by four digits and never by a name — the licence can never be reached.
  const r = run([{ ...ROW, account: 'card' }], {
    ACTUAL_MAIL_MAPPING: MAPPING_NAMED_LICENCE,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /not a four-digit key in the mapping/);
  assert.match(r.stdout, /no-inbound-alert:main/);
});

test('a complete mapping says nothing about licences', () => {
  const r = run([ROW], { ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01' }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/inert/.test(r.stderr), 'no warning when there is nothing to warn about');
});

test('a mapping path that does not exist says so, rather than throwing ENOENT', () => {
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: join(TMP, 'nope.json') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /which does not exist/);
});

// --- credentials ------------------------------------------------------------------------

test('a dry run needs the same credentials as a real one — it reads the live budget', () => {
  // The Quickstart sends every newcomer down the dry-run path first, with a .env freshly copied
  // from .env.example. Exempt from this check, it died inside the Actual library with
  // `Could not get remote files`.
  const r = run([ROW], { ACTUAL_SERVER_URL: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ACTUAL_SERVER_URL is not set/);
});

// --- FX_MARKUP bounds -------------------------------------------------------------------
//
// The README documents 0.003 and glosses it as 0.3%, which is the phrasing that gets typed back
// as `0.3` — inflating every foreign transaction by 30% with nothing to fail.

const REJECTED = /FX_MARKUP must be a fraction/;

test('FX_MARKUP=0.3 is refused — the percentage typo', () => {
  const r = run([ROW], { FX_MARKUP: '0.3' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, REJECTED);
});

test('FX_MARKUP="0.3%" is refused rather than becoming NaN', () => {
  // NaN propagated to `amount: null`, a row Actual accepts.
  const r = run([ROW], { FX_MARKUP: '0.3%' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, REJECTED);
});

test('a negative FX_MARKUP is refused', () => {
  const r = run([ROW], { FX_MARKUP: '-0.001' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, REJECTED);
});

test('0.1 is the boundary and is accepted; just over it is not', () => {
  const over = run([ROW], { FX_MARKUP: '0.100001' });
  assert.equal(over.status, 1);
  assert.match(over.stderr, REJECTED);

  const at = run([ROW], { FX_MARKUP: '0.1' }, { stub: true });
  assert.equal(at.status, 0, at.stderr);
  assert.doesNotMatch(at.stderr, REJECTED);
});

test('0 is accepted — a budget whose bank charges no spread is legitimate', () => {
  const r = run([ROW], { FX_MARKUP: '0' }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, REJECTED);
});

// --- the reconciliation floor -----------------------------------------------------------

const sgToday = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const sgDayOffset = (days) => new Date(Date.now() + (8 + days * 24) * 3600 * 1000)
  .toISOString().slice(0, 10);

test('a floor in the future is refused — it would skip every row and report success', () => {
  const r = run([ROW], { ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: '2126-01-01' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ACTUAL_MAIL_RECONCILED_THROUGH/);
});

test('a floor set to TODAY is refused — the rest of today would be lost permanently', () => {
  // The floor is inclusive, so today's remaining rows are skipped now and skipped again
  // tomorrow, because the floor never moves backwards. config.env.example's "Bump it when you
  // reconcile" is the instruction that produces exactly this.
  const r = run([ROW], { ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: sgToday() });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /which is today/);
});

test('a floor set to yesterday is accepted', () => {
  const r = run([ROW], { ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: sgDayOffset(-1) },
    { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /RECONCILED_THROUGH/);
});

test('a real import with no floor at all is refused', () => {
  const r = run([ROW], { ACTUAL_MAIL_DRY_RUN: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ACTUAL_MAIL_RECONCILED_THROUGH is not set/);
});

// --- the sync that earns the success line ------------------------------------------------

test('a failed sync fails the run instead of reporting an import that is not on the server', () => {
  // api.shutdown() syncs inside its own `catch {}`, so a down server, an expired password or a
  // rejected sync used to give a success message, exit 0 and a healthy heartbeat over an empty
  // budget — and the next run's dedupe read the LOCAL cache, found the rows and called them
  // already present, making the "all good" signal permanent.
  const r = run([ROW], {
    ACTUAL_MAIL_DRY_RUN: '',
    ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01',
    STUB_SYNC_FAIL: '1',
  }, { stub: true });
  assert.notEqual(r.status, 0, 'a rejected sync must not exit 0');
  assert.doesNotMatch(r.stderr, /^imported \d+ row/m, 'and must not claim the import happened');
  assert.match(r.stderr, /stub: sync rejected/);
});

test('a real import that syncs cleanly reports its counts and exits 0', () => {
  const r = run([ROW], {
    ACTUAL_MAIL_DRY_RUN: '',
    ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /imported 1 row/);
});

// --- download failures ----------------------------------------------------------------------

test('a budget on a newer schema is refused by name, before the client shuts down', () => {
  const r = run([ROW], { STUB_DOWNLOAD_FAIL: 'schema', STUB_SHUTDOWN_MARK: '1' }, { stub: true });
  assert.equal(r.status, 1);
  const refusal = r.stderr.search(/^actual-mail: the budget uses a newer schema/m);
  const shutdown = r.stderr.indexOf('stub: shutdown');
  assert.ok(refusal >= 0, r.stderr);
  assert.ok(shutdown > refusal, `the refusal must print before shutdown:\n${r.stderr}`);
});

test('any other download error propagates through the shutdown, which is not suppressed', () => {
  const r = run([ROW], { STUB_DOWNLOAD_FAIL: 'other', STUB_SHUTDOWN_MARK: '1' }, { stub: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /stub: download rejected/);
  assert.match(r.stderr, /stub: shutdown/, 'the outer finally still shuts the client down');
  // A shutdown that fails there is reported, not swallowed.
  const f = run([ROW], { STUB_DOWNLOAD_FAIL: 'other', STUB_SHUTDOWN_FAIL: '1' }, { stub: true });
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /stub: shutdown rejected/);
});

// --- the example mapping ------------------------------------------------------------------

test('mapping.example.json shows all eight key shapes the README describes', () => {
  // The four-digit account key is the least guessable of them and a hard error on a user's first
  // PayNow transfer, and it was the one the example left out. The count is asserted too: without
  // it, deleting a line from the example failed nothing, which is how a shape goes missing again.
  const keys = Object.keys(JSON.parse(readFileSync(new URL('../mapping.example.json', import.meta.url))));
  assert.equal(keys.length, 9, 'eight shapes, and the named shape appears twice');
  assert.ok(keys.includes('card'), 'a card key');
  assert.ok(keys.includes('main'), 'a main-account key');
  assert.ok(keys.some((k) => /^\d{4}$/.test(k)), 'a four-digit account key');
  assert.ok(keys.some((k) => k.startsWith('pot:')), 'a pot key');
  assert.ok(keys.some((k) => k.startsWith('wise-')), 'a Wise balance key');
  assert.ok(keys.some((k) => /^up-[0-9a-f-]{36}$/.test(k)), 'an Up account key');
  assert.ok(keys.some((k) => k.startsWith('up-transfer:')), 'an up-transfer key');
  // The licence key, and it has to be four-digit: the loader now warns about any other shape,
  // because a payee names an account by digits and never by a name.
  assert.ok(keys.some((k) => /^no-inbound-alert:\d{4}$/.test(k)), 'a no-inbound-alert licence key');
  // The untracked key carries null, not an id, and the example is the only place that shape is
  // written down. A UUID here would read as "point it at an account", which is the thing it
  // exists to avoid.
  const untracked = keys.filter((k) => k.startsWith('untracked:'));
  assert.equal(untracked.length, 1, 'an untracked source-account key');
  const example = JSON.parse(readFileSync(new URL('../mapping.example.json', import.meta.url)));
  assert.equal(example[untracked[0]], null, 'an untracked key names no account');
});

// --- untracked source accounts ----------------------------------------------------------
//
// Wise holds a balance per currency; the budget carries one SGD Wise account. A wise-aud row
// mapped into it was FX-converted and booked as an SGD debit that never happened. The licence
// has to survive the mapping-completeness gate, which runs before loadRows ever sees the row.

const AUD_ROW = { ...ROW, id: 'aud-1', source: 'wise', account: 'wise-aud',
                  amount: '-42.00', currency: 'AUD', payee: 'TEST MERCHANT AU' };

test('an untracked account is not reported as a missing mapping key', () => {
  const r = run([ROW, AUD_ROW],
    { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/missing \d+ key/.test(r.stderr), 'a deliberately untracked account is not missing');
});

test('the run reports how many rows were set aside as untracked', () => {
  const r = run([ROW, AUD_ROW],
    { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  // The summary line is stderr, which is what run.sh ships into the Discord webhook body. A
  // count carries no account key, so it is safe there where the key itself would not be.
  assert.match(r.stderr, /1 untracked/);
  // The whole point: it is set aside, not converted. An FX-estimated count here would mean the
  // AUD row went through the rate path into the SGD account, which is the defect.
  assert.ok(!/FX-estimated/.test(r.stderr), 'an untracked row must not be FX-estimated');
  // And the row itself never reaches a budget line.
  assert.ok(!r.stdout.includes('aud-1'), 'an untracked row must not be written');
  assert.equal(r.stdout.match(/^DRY /gm).length, 1);
});

test('a mapping key with an unrecognised prefix is refused, not quietly ignored', () => {
  // The failure this prevents is not a missing import — it is an invented one. `untraked:` is
  // not a licence, so the ordinary key still resolves and the AUD row is FX-converted into the
  // SGD account. Refusing beats warning here: a warning still writes the money.
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: MAPPING_TYPO_PREFIX }, { stub: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unrecognised prefix/);
  // Same channel split as every other mapping complaint: the shape on stderr, which run.sh
  // ships to Discord, and the key itself on stdout, which stays on the host.
  assert.ok(!r.stderr.includes('untraked:wise-aud'), 'a mapping key must not reach the alert body');
  assert.match(r.stdout, /untraked:wise-aud/);
});

test('an untracked key carrying an account id is refused', () => {
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED_VALUE }, { stub: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must be null/);
});

test('the untracked keys in force are named on stdout, so a quiet day is not mistaken for an unconfigured one', () => {
  // Without this, "the mechanism is on and nothing matched" and "nobody ever added the key"
  // produce byte-identical output, which is how the fix ships switched off and nobody notices.
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /untracked source account\(s\) in force/);
  assert.match(r.stdout, /wise-aud/);
});

test('an untracked licence over a pot target is refused rather than silently doing nothing', () => {
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED_POT }, { stub: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pot target cannot be untracked/);
});

test('an untracked account that is still mapped is refused, because it can still be written to', () => {
  // Not a tidiness rule. While the ordinary key resolves, the account remains a legal target for
  // a transfer leg invented from a payee, so money is written INTO an account the operator has
  // declared outside the budget. Refusing the coexistence is what makes "untracked" mean
  // unresolvable, which closes pairing, licence targeting and the direct write in one place
  // rather than three.
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: MAPPING_UNTRACKED_COEXIST }, { stub: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /also mapped/);
  assert.ok(!r.stderr.includes('untracked:0000'), 'a mapping key must not reach the alert body');
  assert.match(r.stdout, /untracked:0000/);
});

test('every mapping problem in one run, not one per run cycle', () => {
  // The file promises this 40 lines above the missing-key check, and three sequential exits
  // broke it: an operator with two mistakes fixed one, waited an hour, and found the next.
  const both = join(TMP, 'mapping-two-faults.json');
  writeFileSync(both, JSON.stringify({
    '0000': '00000000-0000-0000-0000-00000000000a',
    'untraked:wise-aud': null,
    'untracked:wise-usd': '00000000-0000-0000-0000-00000000000c',
  }));
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: both }, { stub: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unrecognised prefix/);
  assert.match(r.stderr, /must be null/);
});

test('the in-force listing says how many rows each untracked key matched', () => {
  // A typo in the KEY half passes every refusal — it is a legal prefix, a null value and no
  // colon — and then matches nothing while the ordinary key still imports the rows. A count of
  // zero beside the key is what makes that visible without a per-run warning nobody would read.
  const m = join(TMP, 'mapping-untracked-counts.json');
  writeFileSync(m, JSON.stringify({
    '0000': '00000000-0000-0000-0000-00000000000a',
    'untracked:wise-aud': null,
    'untracked:wise-uad': null,
  }));
  const aud = { ...ROW, id: 'aud-2', source: 'wise', account: 'wise-aud',
                amount: '-42.00', currency: 'AUD', payee: 'TEST MERCHANT AU' };
  const r = run([ROW, aud], { ACTUAL_MAIL_MAPPING: m }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wise-aud \(1 row/);
  assert.match(r.stdout, /wise-uad \(0 rows/);
});

// --- relinking a pair whose counterpart is already in the budget --------------------------

const RELINK_ROWS = [
  { ...ROW, id: 'r-out', account: '0000', amount: '-700.00', payee: 'somebody',
    type: 'transfer_out', date: '2026-07-28T07:24:00+08:00', raw_ref: '<u>' },
  { ...ROW, id: 'r-in', account: 'card', amount: '700.00', payee: 'somebody',
    type: 'transfer_in', date: '2026-07-28T07:24:00+08:00', raw_ref: '<t>' },
];
// The `card` leg is already a plain transaction in the budget, as it would be after arriving in
// an earlier run than its partner.
const RELINK_EXISTING = JSON.stringify({
  '00000000-0000-0000-0000-00000000000b': [
    { id: 'existing-1', imported_id: 'r-in', amount: 70000, date: '2026-07-28' },
  ],
});

test('a dry run reports the relink and deletes NOTHING', () => {
  // The whole point of a rehearsal. A dry run that deletes a real transaction would be the worst
  // possible version of the ACTUAL_MAIL_DRY_RUN bug this repo already fixed once.
  const deletes = join(TMP, 'deletes-dry.log');
  writeFileSync(deletes, '');
  const r = run(RELINK_ROWS, {
    STUB_EXISTING: RELINK_EXISTING, STUB_DELETES: deletes,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(deletes, 'utf8'), '', 'a dry run must not delete a transaction');
  assert.match(r.stdout, /WOULD DELETE/);
  // And NOT the past tense on the same run whose last line says "nothing written". Asserting the
  // presence of one wording says nothing about the absence of the contradictory one.
  assert.doesNotMatch(r.stdout, /^DELETED/m);
});

test('a real run deletes the stale leg and counts the relink', () => {
  const deletes = join(TMP, 'deletes-real.log');
  writeFileSync(deletes, '');
  const r = run(RELINK_ROWS, {
    STUB_EXISTING: RELINK_EXISTING, STUB_DELETES: deletes,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(deletes, 'utf8').trim(), 'existing-1');
  assert.match(r.stderr, /1 transfer\(s\) relinked/);
});

test('a dry run does not clear a mirror either', () => {
  // Same principle as the delete: a rehearsal writes nothing at all, including a flag.
  const updates = join(TMP, 'updates-dry.log');
  writeFileSync(updates, '');
  const r = run(RELINK_ROWS, {
    STUB_EXISTING: RELINK_EXISTING, STUB_UPDATES: updates,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(updates, 'utf8'), '', 'a dry run must not update a transaction');
});

// --- adopting a hand entry ----------------------------------------------------------------
//
// A transaction typed in by hand before the alert arrives carries no imported_id, so the dedupe
// cannot see it, and the loader used to write the alert's row beside it: the same money twice.

const HAND_EXISTING = JSON.stringify({
  '00000000-0000-0000-0000-00000000000a': [
    { id: 'hand-1', imported_id: null, amount: -318, date: '2026-07-30' },
  ],
});

test('a real run adopts the hand entry instead of writing a second copy, and syncs', () => {
  const updates = join(TMP, 'updates-adopt.log');
  writeFileSync(updates, '');
  const r = run([ROW], {
    STUB_EXISTING: HAND_EXISTING, STUB_UPDATES: updates,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  const [line] = readFileSync(updates, 'utf8').trim().split('\n');
  const [id, fields] = [line.slice(0, line.indexOf(':')), JSON.parse(line.slice(line.indexOf(':') + 1))];
  assert.equal(id, 'hand-1');
  assert.deepEqual(fields, { imported_id: 'row-1', date: '2026-07-28',
    imported_payee: 'TEST MERCHANT SG', cleared: true });
  assert.doesNotMatch(r.stdout, /^WROTE /m, 'no addTransactions row for an adopted entry');
  assert.match(r.stdout, /^ADOPTED 2026-07-28 -318 00000000-0000-0000-0000-00000000000a hand-1$/m);
  assert.match(r.stderr, /imported 0 row\(s\), 1 adopted/);
  assert.ok(!r.stderr.includes('hand-1') && !r.stderr.includes('318'), 'values stay off stderr');
});

test('an adoption alone still syncs, so a failed sync fails the run', () => {
  const r = run([ROW], {
    STUB_EXISTING: HAND_EXISTING, STUB_SYNC_FAIL: '1',
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
  }, { stub: true });
  assert.notEqual(r.status, 0, 'an unsynced adoption must not exit 0');
  assert.match(r.stderr, /stub: sync rejected/);
});

test('a dry run reports the adoption and updates nothing', () => {
  const updates = join(TMP, 'updates-adopt-dry.log');
  writeFileSync(updates, '');
  const r = run([ROW], {
    STUB_EXISTING: HAND_EXISTING, STUB_UPDATES: updates,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(updates, 'utf8'), '', 'a dry run must not update a transaction');
  assert.match(r.stdout, /^WOULD ADOPT 2026-07-28 -318 /m);
  assert.doesNotMatch(r.stdout, /^ADOPTED/m);
  assert.doesNotMatch(r.stdout, /^DRY /m, 'the adopted row is not also reported as a write');
  assert.match(r.stderr, /1 adopted/);
});

// A balance correction row has no imported_id either, but it is not a hand entry.
test('the Wise balance adjustment is never adopted, by its payee or by its notes', () => {
  for (const entry of [{ payee: 'payee-adj' }, { notes: 'Wise balance correction, Actual 1.00 vs Wise 4.18' }]) {
    const updates = join(TMP, 'updates-adopt-correction.log');
    writeFileSync(updates, '');
    const r = run([ROW], {
      STUB_EXISTING: JSON.stringify({ '00000000-0000-0000-0000-00000000000a': [
        { id: 'adj-1', imported_id: null, amount: -318, date: '2026-07-28', ...entry }] }),
      STUB_UPDATES: updates, ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
    }, { stub: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(updates, 'utf8'), '', JSON.stringify(entry));
    assert.match(r.stdout, /^WROTE 2026-07-28 row-1$/m);
  }
});

const TWO_HANDS = JSON.stringify({ '00000000-0000-0000-0000-00000000000a': [
  { id: 'hand-1', imported_id: null, amount: -318, date: '2026-07-27' },
  { id: 'hand-2', imported_id: null, amount: -318, date: '2026-07-29' },
] });

test('a row matching two hand entries is written as new, with a notice carrying no values', () => {
  const updates = join(TMP, 'updates-adopt-ambiguous.log');
  writeFileSync(updates, '');
  const r = run([ROW], {
    STUB_EXISTING: TWO_HANDS, STUB_UPDATES: updates,
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(updates, 'utf8'), '', 'an ambiguous match updates nothing');
  assert.match(r.stdout, /^WROTE 2026-07-28 row-1$/m);
  assert.match(r.stderr, /^notice: 1 incoming row\(s\) matched hand entries ambiguously, written as new$/m);
  assert.doesNotMatch(r.stderr, /318|hand-/);
});

test('in a dry run the ambiguity notice says the row would be written, not that it was', () => {
  const r = run([ROW], { STUB_EXISTING: TWO_HANDS, ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01' },
    { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr,
    /^notice: 1 incoming row\(s\) matched hand entries ambiguously, would be written as new$/m);
});

test('two bank rows against one hand entry raise the same notice', () => {
  const r = run([ROW, { ...ROW, id: 'row-2', date: '2026-07-30T07:24:00+08:00' }], {
    STUB_EXISTING: JSON.stringify({ '00000000-0000-0000-0000-00000000000a': [
      { id: 'hand-1', imported_id: null, amount: -318, date: '2026-07-29' },
    ] }),
    ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ACTUAL_MAIL_DRY_RUN: '0',
  }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^notice: 2 incoming row\(s\) matched hand entries ambiguously, written as new$/m);
});

// --- a dry run opens a throwaway copy of the budget -------------------------------------------
// The client syncs a cached budget when it opens it and again at shutdown, so a dry run over
// ACTUAL_DATA_DIR could upload changes an earlier run left pending there. tend already isolates
// its dry run this way; the loader now does too.
function initDirOf(env) {
  const log = join(TMP, `init-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(log, '');
  const r = run([ROW], { STUB_INIT_LOG: log, ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01', ...env }, { stub: true });
  return { r, dir: readFileSync(log, 'utf8').trim() };
}

test('a dry run opens the budget in a fresh temporary directory, and removes it', () => {
  const { r, dir } = initDirOf({});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(dir, 'init was called');
  const cache = join(TMP, 'cache');
  assert.notEqual(dir, cache);
  assert.ok(!dir.startsWith(cache), dir);
  assert.ok(!existsSync(dir), `${dir} was left behind`);
});

test('a real run opens the configured data directory', () => {
  const { r, dir } = initDirOf({ ACTUAL_MAIL_DRY_RUN: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dir, join(TMP, 'cache'));
});

for (const fail of ['other', 'schema']) {
  test(`a dry run whose download fails (${fail}) still removes its temporary directory`, () => {
    const { r, dir } = initDirOf({ STUB_DOWNLOAD_FAIL: fail });
    assert.notEqual(r.status, 0);
    assert.ok(dir, 'init was called');
    assert.ok(!existsSync(dir), `${dir} was left behind`);
  });
}

// --- a mapping that is not JSON ----------------------------------------------------------------
// The parser's message quotes the input, and mapping.json holds account ids. stderr is the alert
// body, so it gets the fixed line and the parser's text goes to stdout.
test('a mapping that is not JSON: a fixed line on stderr, the parser detail on stdout', () => {
  const bad = join(TMP, 'mapping-bad.json');
  writeFileSync(bad, '{"0000": leaky-account-9}');
  const r = run([ROW], { ACTUAL_MAIL_MAPPING: bad });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'actual-mail: mapping.json is not valid JSON, the detail is on stdout');
  assert.match(r.stdout, /not valid JSON/);
});

// --- the travel feed sink --------------------------------------------------------------------
// spawnSync blocks this process's event loop, so a sink served from here could never answer it.
// Same arguments and result shape as spawnSync, asynchronously.
function spawnAsync(cmd, args, { input, encoding, ...opts }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding(encoding).on('data', (d) => { stdout += d; });
    child.stderr.setEncoding(encoding).on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function sinkServer(status) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? { added: 0, merged: 0, offered: 0, ignored: 0 } : {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/api/feed/sample`, requests,
    close: () => new Promise((resolve) => server.close(resolve)) };
}

const ROW2 = { ...ROW, id: 'row-2', account: 'card', amount: '-8.30', payee: 'TEST SHOP SG',
  raw_ref: '<c@d>' };
const SINK_ENV = { ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01',
  SINK_TOKEN: 'tok-sample', SINK_ACCESS_ID: 'id-sample', SINK_ACCESS_SECRET: 'sec-sample' };
// Each test gets its own data directory unless it passes one, because the sink's pending file
// lives there and a batch one test failed to deliver would otherwise ride along into the next.
const runSink = (lines, env) => run(lines, {
  ...SINK_ENV, ACTUAL_DATA_DIR: mkdtempSync(join(TMP, 'sink-cache-')), ...env,
}, { stub: true }, spawnAsync);

test('without SINK_URL a real run says nothing about a sink', () => {
  const r = run([ROW, ROW2], { ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: '2020-01-01' },
    { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /sink/);
});

test('the rows a real run wrote go to the sink in one POST, with both credentials', async () => {
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: sink.url });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^imported 2 row/m);
    assert.match(r.stderr, /^sink sent 2 row\(s\)$/m);
    assert.equal(sink.requests.length, 1);
    const [req] = sink.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/feed/sample');
    assert.equal(req.headers.authorization, 'Bearer tok-sample');
    assert.equal(req.headers['cf-access-client-id'], 'id-sample');
    assert.equal(req.headers['cf-access-client-secret'], 'sec-sample');
    assert.deepEqual(req.body.rows.map((x) => [x.rowId, x.amount, x.kind]),
      [['row-1', 318, 'debit'], ['row-2', 830, 'debit']]);
    assert.doesNotMatch(r.stdout + r.stderr, /tok-sample|sec-sample/);
  } finally { await sink.close(); }
});

test('a sink answering 500 is logged by status and the run still exits 0', async () => {
  const sink = await sinkServer(500);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: sink.url });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^imported 2 row/m);
    assert.match(r.stderr, /^sink failed 500$/m);
    // stderr is the alert body, so no payee or amount rides out on the failure line.
    assert.doesNotMatch(r.stderr, /TEST MERCHANT|TEST SHOP|3\.18|8\.30/);
  } finally { await sink.close(); }
});

test('an unreachable sink is "sink failed network" and the run still exits 0', async () => {
  const r = await runSink([ROW], { SINK_URL: 'http://127.0.0.1:1/api/feed/sample' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^sink failed network$/m);
});

test('an own-account transfer the run booked is not sent', async () => {
  const sink = await sinkServer(200);
  try {
    const pair = RELINK_ROWS.map((x) => ({ ...x, id: `${x.id}-sink` }));
    const r = await runSink([ROW, ...pair], { SINK_URL: sink.url });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /1 transfer\(s\)/);
    assert.deepEqual(sink.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1']);
  } finally { await sink.close(); }
});

test('a dry run sends nothing to the sink', async () => {
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: sink.url, ACTUAL_MAIL_DRY_RUN: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sink.requests.length, 0);
  } finally { await sink.close(); }
});

test('an adopted row is sent too, by its bank row id', async () => {
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW], { SINK_URL: sink.url, STUB_EXISTING: HAND_EXISTING,
      ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /1 adopted/);
    assert.deepEqual(sink.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1']);
  } finally { await sink.close(); }
});

test('a batch the sink refused is retried by the next run, even one that writes nothing', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  const down = await sinkServer(500);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: down.url, ACTUAL_DATA_DIR: cache });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^sink failed 500$/m);
  } finally { await down.close(); }

  // The same rows again, now already in the budget, so this run writes nothing new.
  const present = JSON.stringify({
    '00000000-0000-0000-0000-00000000000a': [{ id: 't1', imported_id: 'row-1', amount: -318, date: '2026-07-28' }],
    '00000000-0000-0000-0000-00000000000b': [{ id: 't2', imported_id: 'row-2', amount: -830, date: '2026-07-28' }],
  });
  const up = await sinkServer(200);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: up.url, ACTUAL_DATA_DIR: cache, STUB_EXISTING: present });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^imported 0 row/m);
    assert.deepEqual(up.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1', 'row-2']);
    assert.deepEqual(pendingNames(cache), [], 'delivered rows leave no pending file');
  } finally { await up.close(); }
});

const pendingNames = (dir) => readdirSync(dir).filter((n) => n.startsWith('sink-pending-'));

test('a null in the pending file cannot fail a run whose import succeeded', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  writeFileSync(join(cache, 'sink-pending-0-0.json'), '[null]');
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^sink pending dropped 1 malformed row\(s\)$/m);
    assert.deepEqual(sink.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1']);
  } finally { await sink.close(); }
});

test('an unreadable pending file skips the sink, keeps the file and still exits 0', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  const bad = join(cache, 'sink-pending-0-0.json');
  writeFileSync(bad, '[{"id":"row-old"');
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^sink pending unreadable$/m);
    assert.equal(sink.requests.length, 0);
    assert.equal(readFileSync(bad, 'utf8'), '[{"id":"row-old"');
    assert.equal(pendingNames(cache).length, 2, 'this run\'s row is held in a file of its own');
  } finally { await sink.close(); }
});

// --- a load that fails part way ----------------------------------------------------------------
// Actual can accept one account's rows and then fail on the next account, or fail the final
// sync. The run still fails loudly, but the rows Actual accepted are queued for the sink, because
// the next run's dedupe sees them as already present and never hands them back.

const pendingIdsIn = (dir) => pendingNames(dir)
  .flatMap((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')).map((x) => x.id));
const PRESENT_1 = JSON.stringify({
  '00000000-0000-0000-0000-00000000000a': [{ id: 't1', imported_id: 'row-1', amount: -318, date: '2026-07-28' }],
});
const PRESENT_BOTH = JSON.stringify({
  '00000000-0000-0000-0000-00000000000a': [{ id: 't1', imported_id: 'row-1', amount: -318, date: '2026-07-28' }],
  '00000000-0000-0000-0000-00000000000b': [{ id: 't2', imported_id: 'row-2', amount: -830, date: '2026-07-28' }],
});

test('a second account that fails keeps the first account\'s rows for the next run, which has nothing new', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  const sink = await sinkServer(200);
  try {
    // row-1 lands in account a, then account b's write throws.
    const r = await runSink([ROW, ROW2], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache,
      STUB_ADD_FAIL: '00000000-0000-0000-0000-00000000000b' });
    assert.equal(r.status, 1, 'the load failure still fails the run');
    assert.match(r.stderr, /stub: write rejected/);
    assert.doesNotMatch(r.stderr, /^imported \d+ row/m);
    assert.doesNotMatch(r.stderr, /^sink /m, 'the failure path adds no log line');
    assert.equal(sink.requests.length, 0, 'nothing is sent before a successful sync');
    assert.deepEqual(pendingIdsIn(cache), ['row-1'], 'only the accepted row is queued');

    // The retry: row-1 is in the budget now, account b is fixed but its row is not in this
    // window, so the run writes nothing new.
    const again = await runSink([ROW], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache, STUB_EXISTING: PRESENT_1 });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /^imported 0 row/m);
    assert.deepEqual(sink.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1']);
    assert.deepEqual(pendingNames(cache), []);
  } finally { await sink.close(); }
});

test('a final sync that fails keeps the written rows for the next run, which has nothing new', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  const sink = await sinkServer(200);
  try {
    const r = await runSink([ROW, ROW2], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache, STUB_SYNC_FAIL: '1' });
    assert.equal(r.status, 1, 'the sync failure still fails the run');
    assert.match(r.stderr, /stub: sync rejected/);
    assert.doesNotMatch(r.stderr, /^sink /m);
    assert.equal(sink.requests.length, 0);
    assert.deepEqual(pendingIdsIn(cache), ['row-1', 'row-2']);

    const again = await runSink([ROW, ROW2], { SINK_URL: sink.url, ACTUAL_DATA_DIR: cache,
      STUB_EXISTING: PRESENT_BOTH });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /^imported 0 row/m);
    assert.deepEqual(sink.requests.flatMap((q) => q.body.rows.map((x) => x.rowId)), ['row-1', 'row-2']);
    assert.deepEqual(pendingNames(cache), []);
  } finally { await sink.close(); }
});

test('a failed load with the sink off queues nothing', async () => {
  const cache = mkdtempSync(join(TMP, 'sink-cache-'));
  const r = await runSink([ROW, ROW2], { ACTUAL_DATA_DIR: cache, STUB_SYNC_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.deepEqual(pendingNames(cache), []);
});

// --- Up ------------------------------------------------------------------------------------
// The rules are in test/load/up.test.js. These cover what the command adds: the mapping checks,
// the stdin checks on the fields only Up rows carry, and which stream each line goes to.

const UP_TARGET = '00000000-0000-0000-0000-00000000000a';
const UP_ACCT = `up-${UP_TARGET}`;
const upMapping = (name, extra) => {
  const file = join(TMP, name);
  writeFileSync(file, JSON.stringify({ [UP_ACCT]: UP_TARGET, ...extra }));
  return file;
};
const UP_ROW = { id: 'up-1', source: 'up', account: UP_ACCT, date: '2026-07-28T01:00:00.000Z',
  amount: '-20.00', currency: 'AUD', payee: 'Test Bank', type: 'transfer_out', raw_ref: 'r1',
  charged: '-20.00', charged_currency: 'AUD', settled: '2026-07-28T01:00:00.000Z' };

test('an Up bank transfer with no up-transfer key: a count on stderr, the row on stdout', () => {
  const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping('up-plain.json') }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /1 row\(s\) would be written, 1 Up move\(s\) imported as ordinary/);
  assert.ok(!r.stderr.includes('Test Bank'), 'a payee never reaches the alert channel');
  assert.match(r.stdout, /^UP ORDINARY 2026-07-28 +-2000 +Test Bank$/m);
});

test('the same row with an up-transfer key is a transfer', () => {
  const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping('up-rule.json',
    { 'up-transfer:test bank': '00000000-0000-0000-0000-00000000000b' }) }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /1 transfer\(s\)/);
  assert.ok(!/ordinary/.test(r.stderr), r.stderr);
});

test('an up-transfer key with no text, or no account, is refused', () => {
  // Empty text is contained in every description, so every bank transfer would become this one.
  for (const [i, extra] of [{ 'up-transfer: ': UP_TARGET }, { 'up-transfer:Test Bank': null }].entries()) {
    const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping(`up-bad-${i}.json`, extra) }, { stub: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /up-transfer:/);
  }
});

test('a malformed charged amount or settled date is refused by line', () => {
  const env = { ACTUAL_MAIL_MAPPING: upMapping('up-stdin.json') };
  const a = run([{ ...UP_ROW, charged: '1,000.00' }], env);
  assert.equal(a.status, 1);
  assert.match(a.stderr, /line 1: charged/);
  const b = run([{ ...UP_ROW, settled: 'soon' }], env);
  assert.equal(b.status, 1);
  assert.match(b.stderr, /line 1: settled/);
});

test('an Up move whose row is in the budget unlinked: a notice with no values, the row on stdout', () => {
  const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping('up-unlinked.json',
    { 'up-transfer:test bank': '00000000-0000-0000-0000-00000000000b' }),
  STUB_EXISTING: JSON.stringify({ [UP_TARGET]: [{ id: 'old-1', date: '2026-07-28', amount: -2000, imported_id: 'up-1' }] }) },
  { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^notice: 1 Up move\(s\) need a look, listed on the host$/m);
  assert.ok(!/Test Bank|2000|old-1/.test(r.stderr), r.stderr);
  assert.match(r.stdout, /^UP MOVE NOT LINKED 2026-07-28 +-2000 +Test Bank .*old-1/m);
});

test('an Up move already entered by hand: WOULD ADOPT, naming the day it was entered under', () => {
  const other = '00000000-0000-0000-0000-00000000000b';
  const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping('up-hand.json', { 'up-transfer:test bank': other }),
    STUB_EXISTING: JSON.stringify({
      [UP_TARGET]: [{ id: 'hand-1', date: '2026-07-27', amount: -2000, transfer_id: 'hand-2' }],
      [other]: [{ id: 'hand-2', date: '2026-07-27', amount: 2000, transfer_id: 'hand-1' }] }) }, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /0 row\(s\) would be written, 1 adopted/);
  assert.match(r.stdout, /^WOULD ADOPT MOVE 2026-07-28 +-2000 .*hand-1.*entered as 2026-07-27$/m);
});

test('a dry run lists a same-amount transfer entered just before the start date, and books the move', () => {
  const other = '00000000-0000-0000-0000-00000000000b';
  const env = { UP_START_DATE: '2026-07-28', ACTUAL_MAIL_MAPPING: upMapping('up-old.json', { 'up-transfer:test bank': other }),
    STUB_EXISTING: JSON.stringify({
      [UP_TARGET]: [{ id: 'hand-1', date: '2026-07-21', amount: -2000, transfer_id: 'hand-2' }],
      [other]: [{ id: 'hand-2', date: '2026-07-21', amount: 2000, transfer_id: 'hand-1' }] }) };
  const r = run([UP_ROW], env, { stub: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /1 row\(s\) would be written, 1 transfer\(s\)/);
  assert.match(r.stdout, /^UP HAND ENTRY BEFORE START 2026-07-21 +-2000 .*hand-1$/m);
  const real = run([UP_ROW], { ...env, ACTUAL_MAIL_DRY_RUN: '', ACTUAL_MAIL_RECONCILED_THROUGH: '2026-07-01' }, { stub: true });
  assert.ok(!real.stdout.includes('BEFORE START'), 'the rehearsal is where it is looked at');
});

test('Up rows without UP_START_DATE are refused, and other rows do not need it', () => {
  const mapping = { ACTUAL_MAIL_MAPPING: upMapping('up-nostart.json') };
  for (const UP_START_DATE of ['', 'soon']) {
    const r = run([UP_ROW], { ...mapping, UP_START_DATE }, { stub: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /UP_START_DATE/);
  }
  assert.equal(run([ROW], { UP_START_DATE: '' }, { stub: true }).status, 0);
});

test('an Up move linked to another account is named on stdout', () => {
  const [b, c] = ['00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-00000000000c'];
  const r = run([UP_ROW], { ACTUAL_MAIL_MAPPING: upMapping('up-wrong.json', { 'up-transfer:test bank': b }),
    STUB_EXISTING: JSON.stringify({
      [UP_TARGET]: [{ id: 'old-1', date: '2026-07-28', amount: -2000, imported_id: 'up-1', transfer_id: 'c-1' }],
      [c]: [{ id: 'c-1', date: '2026-07-28', amount: 2000, transfer_id: 'old-1' }] }) }, { stub: true });
  assert.match(r.stderr, /^notice: 1 Up move\(s\) need a look/m);
  assert.match(r.stdout, /^UP MOVE LINKED DIFFERENTLY 2026-07-28 +-2000 +Test Bank .*old-1/m);
});
