import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideBalance, balancePass, formatCents } from '../../src/tend/wise-balance.js';

// --- the rule ----------------------------------------------------------------------------------

test('equal balances are ok', () => {
  assert.deepEqual(decideBalance(5000, 5000), { kind: 'ok', diffCents: 0 });
});

// Alert only: there is no small gap that gets written off.
test('any gap is off, one cent or a hundred, in either direction, diff = wise - actual', () => {
  assert.deepEqual(decideBalance(5000, 5001), { kind: 'off', diffCents: 1 });
  assert.deepEqual(decideBalance(5000, 5100), { kind: 'off', diffCents: 100 });
  assert.deepEqual(decideBalance(5100, 5000), { kind: 'off', diffCents: -100 });
  assert.deepEqual(decideBalance(5000, 5101), { kind: 'off', diffCents: 101 });
});

test('no Wise figure is unknown', () => {
  assert.equal(decideBalance(5000, null).kind, 'unknown');
});

test('cents format as signed decimals', () => {
  assert.equal(formatCents(123456), '1234.56');
  assert.equal(formatCents(-5), '-0.05');
  assert.equal(formatCents(0), '0.00');
});

// --- the pass ----------------------------------------------------------------------------------

const ACCT = 'acct-wise';
const TODAY = '2026-03-01';

// Records every call. Any method other than the balance read is a write the pass must never make.
function fakeApi(balance) {
  const calls = [];
  const write = (name) => async (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    getAccountBalance: async (id, cutoff) => { calls.push(['balance', id, cutoff]); return balance; },
    addTransactions: write('add'),
    updateTransaction: write('update'),
    createPayee: write('createPayee'),
  };
}

function ctx(over = {}) {
  const out = [];
  const err = [];
  return {
    out, err,
    ctx: { today: TODAY, accountId: ACCT, wiseCents: 5050,
      local: (l) => out.push(l), notice: (l) => err.push(l), ...over },
  };
}
const kinds = (api) => api.calls.map(([k]) => k);
const NOTICE = 'notice: Wise balance differs from Actual, the likely rows are listed on the host';

test('equal: ok, no notice, only the balance read', async () => {
  const api = fakeApi(5050);
  const { ctx: c, err } = ctx();
  assert.deepEqual(await balancePass([], api, c), { state: 'ok', notices: 0 });
  assert.deepEqual(kinds(api), ['balance']);
  assert.deepEqual(err, []);
});

// Actual's default cutoff is the process's local day, which on a UTC host at the morning sweep is
// the Singapore yesterday. The Singapore today goes in as a YYYY-MM-DD string.
test('the Actual balance is read through the Singapore today, as a date string', async () => {
  const api = fakeApi(5050);
  await balancePass([], api, ctx().ctx);
  assert.deepEqual(api.calls[0], ['balance', ACCT, TODAY]);
});

const TXNS = [
  { id: 'hand', account: ACCT, date: '2026-02-20', amount: -400, imported_id: null, payee_name: 'X' },
  { id: 'imp', account: ACCT, date: '2026-02-21', amount: -100, imported_id: 'row-1' },
  { id: 'old', account: ACCT, date: '2025-12-01', amount: -100, imported_id: null },
  { id: 'other', account: 'acct-other', date: '2026-02-22', amount: -100, imported_id: null },
  { id: 'child', account: ACCT, date: '2026-02-23', amount: -100, imported_id: null, is_child: true },
];

// A gap of S$1.00 or less used to be written off as an adjustment. Now every gap is the same:
// a plain notice with no amounts, the figures and likely rows on stdout, nothing written.
for (const [label, actual] of [['one cent', 5049], ['S$0.50', 5000], ['S$1.00', 4950], ['over S$1', 1000],
  ['Actual above Wise', 5100]]) {
  test(`a gap of ${label}: wise off, one plain notice, the likely rows listed, nothing written`, async () => {
    const api = fakeApi(actual);
    const { ctx: c, out, err } = ctx();
    assert.deepEqual(await balancePass(TXNS, api, c), { state: 'off', notices: 1 });
    assert.deepEqual(kinds(api), ['balance'], 'a read and nothing else');
    assert.deepEqual(err, [NOTICE]);
    assert.ok(!/\d/.test(err[0]), 'no amount in the notice');
    assert.match(out[0], new RegExp(`^WISE OFF ${5050 - actual} Actual `));
    assert.deepEqual(out.filter((l) => l.startsWith('UNIMPORTED ')).map((l) => l.split(' ')[3]), ['hand']);
  });
}

// The floor no longer matters here: nothing is written, so there is nothing to keep off settled
// history. A floor on or after today changes nothing.
test('a floor on today does not change the check', async () => {
  const api = fakeApi(5000);
  const { ctx: c, err } = ctx({ floor: TODAY });
  assert.deepEqual(await balancePass([], api, c), { state: 'off', notices: 1 });
  assert.deepEqual(err, [NOTICE]);
});

// The figure is the extract's, passed in by run.sh. Without one (Wise failed or was not asked)
// nothing is compared, and the human is told the check did not happen.
for (const [label, wiseCents] of [['absent', null], ['undefined', undefined]]) {
  test(`no Wise figure (${label}): unknown with a notice, nothing read or written`, async () => {
    const api = fakeApi(5000);
    const { ctx: c, err } = ctx({ wiseCents });
    assert.deepEqual(await balancePass([], api, c), { state: 'unknown', notices: 1 });
    assert.deepEqual(err, ['notice: Wise balance could not be checked']);
    assert.deepEqual(api.calls, []);
  });
}

test('no wise-sgd account mapped: unknown with a notice, nothing read', async () => {
  const api = fakeApi(5000);
  const { ctx: c, err } = ctx({ accountId: null });
  assert.deepEqual(await balancePass([], api, c), { state: 'unknown', notices: 1 });
  assert.deepEqual(err, ['notice: Wise balance not checked (no wise-sgd account in the mapping)']);
  assert.deepEqual(api.calls, []);
});
