import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findAdoptions } from '../../src/load/adopt.js';
import { loadRows } from '../../src/load/load.js';

const OPTS = { floor: null, windowDays: 7 };
const fresh = (over = {}) => ({ date: '2026-11-22', amount: 170, imported_id: 'row-1',
  imported_payee: 'TEST MERCHANT', ...over });
const hand = (over = {}) => ({ id: 'h', date: '2026-11-27', amount: 170, imported_id: null,
  transfer_id: null, reconciled: false, is_parent: false, ...over });

test('adopts the one hand entry with the same amount within 7 days', () => {
  const txn = fresh();
  const r = findAdoptions([txn], [hand()], OPTS);
  assert.equal(r.adopt.length, 1);
  assert.equal(r.adopt[0].hand.id, 'h');
  assert.equal(r.adopt[0].txn, txn);
  assert.equal(r.ambiguous.length, 0);
});

test('skips a hand entry outside 7 days, of the other sign, or with an imported_id, transfer_id, '
  + 'reconciled flag, split parent, or date on or before the floor', () => {
  const cases = {
    'outside 7 days': [hand({ date: '2026-11-30' }), OPTS],
    'outside 7 days, before': [hand({ date: '2026-11-14' }), OPTS],
    'other sign': [hand({ amount: -170 }), OPTS],
    'imported_id': [hand({ imported_id: 'some-id' }), OPTS],
    'transfer_id': [hand({ transfer_id: 't' }), OPTS],
    'reconciled': [hand({ reconciled: true }), OPTS],
    'split parent': [hand({ is_parent: true }), OPTS],
    'split parent, grouped': [hand({ subtransactions: [{ amount: 100 }, { amount: 70 }] }), OPTS],
    'on the floor': [hand({ date: '2026-11-20' }), { floor: '2026-11-20', windowDays: 7 }],
    'before the floor': [hand({ date: '2026-11-19' }), { floor: '2026-11-20', windowDays: 7 }],
  };
  for (const [name, [h, opts]] of Object.entries(cases)) {
    const r = findAdoptions([fresh()], [h], opts);
    assert.equal(r.adopt.length, 0, name);
    assert.equal(r.ambiguous.length, 0, name);
  }
});

// A balance correction row carries no imported_id, so it looks like a hand entry. Adopting
// it would stamp a bank row onto the correction and lose the real movement. Matched by its payee
// (by id from the budget's payee list, or by name) or by its notes.
test('a balance correction row is never adopted', () => {
  const cases = {
    'notes': [hand({ notes: 'Wise balance correction, Actual 1.00 vs Wise 2.70' }), OPTS],
    'payee id': [hand({ payee: 'payee-adj' }), { ...OPTS, correctionPayees: new Set(['payee-adj']) }],
    'payee name': [hand({ payee_name: 'Balance adjustment' }), OPTS],
    'payee name, other case': [hand({ payee_name: 'balance ADJUSTMENT ' }), OPTS],
  };
  for (const [name, [h, opts]] of Object.entries(cases)) {
    const r = findAdoptions([fresh()], [h], opts);
    assert.equal(r.adopt.length, 0, name);
    assert.equal(r.ambiguous.length, 0, name);
  }
});

test('notes that only mention a correction, or another payee, are still a hand entry', () => {
  for (const h of [hand({ notes: 'see Wise balance correction' }), hand({ payee: 'payee-other' })]) {
    const r = findAdoptions([fresh()], [h], { ...OPTS, correctionPayees: new Set(['payee-adj']) });
    assert.equal(r.adopt.length, 1, JSON.stringify(h));
  }
});

test('the window is inclusive at exactly 7 days, and the floor admits the day after it', () => {
  assert.equal(findAdoptions([fresh()], [hand({ date: '2026-11-29' })], OPTS).adopt.length, 1);
  assert.equal(findAdoptions([fresh()], [hand({ date: '2026-11-15' })], OPTS).adopt.length, 1);
  assert.equal(findAdoptions([fresh()], [hand({ date: '2026-11-21' })],
    { floor: '2026-11-20', windowDays: 7 }).adopt.length, 1);
});

test('two bank rows against one hand entry is ambiguous', () => {
  const a = fresh({ date: '2026-12-03', amount: 150, imported_id: 'a' });
  const b = fresh({ date: '2026-12-05', amount: 150, imported_id: 'b' });
  const r = findAdoptions([a, b], [hand({ date: '2026-12-04', amount: 150 })], OPTS);
  assert.equal(r.adopt.length, 0);
  assert.deepEqual(r.ambiguous, [a, b]);
});

test('one bank row against two hand entries is ambiguous', () => {
  const txn = fresh();
  const r = findAdoptions([txn],
    [hand({ id: 'h1', date: '2026-11-21' }), hand({ id: 'h2', date: '2026-11-24' })], OPTS);
  assert.equal(r.adopt.length, 0);
  assert.deepEqual(r.ambiguous, [txn]);
});

test('an unrelated row beside an ambiguous pair is still adopted', () => {
  const a = fresh({ amount: 150, imported_id: 'a' });
  const b = fresh({ amount: 150, imported_id: 'b' });
  const c = fresh({ amount: -999, imported_id: 'c' });
  const r = findAdoptions([a, b, c],
    [hand({ id: 'h1', amount: 150 }), hand({ id: 'h2', amount: -999 })], OPTS);
  assert.deepEqual(r.adopt.map((p) => [p.txn.imported_id, p.hand.id]), [['c', 'h2']]);
  assert.deepEqual(r.ambiguous, [a, b]);
});

// --- through loadRows ----------------------------------------------------------------------

// Honours the read bounds, so the widened read is actually exercised: a sink that returned
// everything would pass the window test below with the old, unwidened range.
function budget(existing) {
  const updates = [];
  const added = [];
  return {
    updates, added,
    getTransactions: async (accountId, start, end) =>
      (existing[accountId] ?? []).filter((t) => t.date >= start && t.date <= end),
    addTransactions: async (accountId, txns) => { added.push(...txns); },
    updateTransaction: async (id, fields) => { updates.push([id, fields]); },
  };
}
const row = (over) => ({ id: 'r1', source: 'trust', account: 'main', date: '2026-11-22T10:00:00+08:00',
  amount: '1.70', currency: 'SGD', payee: 'TEST MERCHANT', type: 'card', raw_ref: '<a>', ...over });

test('loadRows reads far enough to find a hand entry dated after every row', async () => {
  const api = budget({ A: [hand({ date: '2026-11-27' })] });
  const adopted = [];
  const r = await loadRows([row()], { main: 'A' }, api, () => null,
    { reconciledThrough: '2026-11-01', onAdopt: (a) => adopted.push(a) });
  assert.equal(r.adopted, 1);
  assert.equal(r.imported, 0);
  assert.equal(api.added.length, 0, 'nothing written beside the hand entry');
  assert.deepEqual(api.updates, [['h', { imported_id: 'r1', date: '2026-11-22',
    imported_payee: 'TEST MERCHANT', cleared: true }]]);
  assert.equal(adopted[0].accountId, 'A');
  assert.equal(adopted[0].hand.id, 'h');
});

test('a transfer row is never adopted, even beside a matching hand entry', async () => {
  // A pot move: its txn carries a transfer payee, and the transfer path owns it.
  const api = budget({ A: [hand({ date: '2026-11-22', amount: -500 })] });
  const r = await loadRows(
    [row({ type: 'pot_transfer', payee: 'Buffer', amount: '-5.00' })],
    { main: 'A', 'pot:Buffer': 'P' }, api, () => null,
    { reconciledThrough: '2026-11-01', transferPayeeFor: (id) => `xfer-${id}` });
  assert.equal(r.adopted, 0);
  assert.equal(r.imported, 1);
  assert.equal(api.updates.length, 0);
});

test('an api without updateTransaction imports as before', async () => {
  const api = budget({ A: [hand({ date: '2026-11-22' })] });
  delete api.updateTransaction;
  const r = await loadRows([row()], { main: 'A' }, api, () => null, { reconciledThrough: '2026-11-01' });
  assert.equal(r.adopted, 0);
  assert.equal(r.imported, 1);
});

test('loadRows never adopts the balance correction, matched by the payee ids it is given', async () => {
  const api = budget({ A: [hand({ date: '2026-11-22', payee: 'payee-adj' })] });
  const r = await loadRows([row()], { main: 'A' }, api, () => null,
    { reconciledThrough: '2026-11-01', correctionPayees: new Set(['payee-adj']) });
  assert.equal(r.adopted, 0);
  assert.equal(r.imported, 1);
  assert.equal(api.updates.length, 0);
});

// A row pairRows matched as one leg of a transfer is that transfer, even when the relink that
// would book it is refused (here: the other leg is already in the budget and categorised). It
// then goes through as an ordinary row with no transfer payee, but it is still not a hand entry's
// bank row, and adopting would stamp a transfer leg onto something the human typed.
test('a transfer leg whose relink was refused is still never adopted', async () => {
  const at = '2026-11-22T10:00:00+08:00';
  const out = row({ id: 'o', account: 'main', amount: '-5.00', date: at, raw_ref: '<o>' });
  const into = row({ id: 'i', source: 'wise', account: 'wise-sgd', amount: '5.00',
    date: '2026-11-22T10:00:30+08:00', raw_ref: '<i>' });
  const api = budget({
    A: [hand({ id: 'h-out', date: '2026-11-22', amount: -500 })],
    W: [{ id: 'w-i', imported_id: 'i', date: '2026-11-22', amount: 500, category: 'c1' }],
  });
  api.deleteTransaction = async () => { throw new Error('nothing may be deleted'); };
  const r = await loadRows([out, into], { main: 'A', 'wise-sgd': 'W' }, api, () => null,
    { reconciledThrough: '2026-11-01', transferPayeeFor: (id) => `xfer-${id}` });
  assert.equal(r.transfersAlreadySeparate, 1, 'the relink was refused');
  assert.equal(r.adopted, 0);
  assert.equal(api.updates.length, 0);
  assert.deepEqual(api.added.map((t) => t.imported_id), ['o']);
});
