import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, matchUndo, undoWindow, recordWrite, planApply } from '../../src/load/undo.js';

// A manifest lists what ONE loader run wrote: `<date> <imported_id>` per line. An archive is not
// one, because a sweep archives every extracted row, including the ones earlier runs imported
// (review, 2026-12-07).
const MANIFEST = '2026-11-25 a1\n2026-11-28 b2+c3\n';
const entries = parseManifest(MANIFEST);

test('a manifest parses to dated ids', () => {
  assert.deepEqual(entries, [{ date: '2026-11-25', id: 'a1' }, { date: '2026-11-28', id: 'b2+c3' }]);
});

test('an archive is refused, because it also holds rows earlier runs imported', () => {
  assert.throws(() => parseManifest('{"id":"a1","date":"2026-11-25"}\n'), /manifest/);
});

test('matches only the exact id written, so half of a joined transfer id is not enough', () => {
  const { remove } = matchUndo(entries, [
    { id: 't1', imported_id: 'a1', date: '2026-11-25' },
    { id: 't2', imported_id: 'b2', date: '2026-11-28' },
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28' },
  ]);
  assert.deepEqual(remove.map((t) => t.id), ['t1', 't3']);
});

test('a reconciled match is kept', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25', reconciled: true }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /reconciled/);
});

test('a match on or before the reconciliation floor is kept', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25' }], { floor: '2026-11-25' });
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /floor/);
});

test('a transfer whose other leg is reconciled is kept, since deleting one leg deletes both', () => {
  const { remove, kept } = matchUndo(entries, [
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'm1' },
    { id: 'm1', imported_id: null, date: '2026-11-28', transfer_id: 't3', reconciled: true },
  ]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /other leg/);
});

test('a transfer whose other leg was not read is kept, not guessed at', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'gone' }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /could not be checked/);
});

test('a transfer whose other leg is open and past the floor is removed', () => {
  const { remove } = matchUndo(entries, [
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'm1' },
    { id: 'm1', imported_id: null, date: '2026-11-28', transfer_id: 't3' },
  ], { floor: '2026-11-01' });
  assert.deepEqual(remove.map((t) => t.id), ['t3']);
});

test('the window covers every entry with a day either side', () => {
  assert.deepEqual(undoWindow(entries), ['2026-11-24', '2026-11-29']);
});

test('no entries, no window', () => {
  assert.equal(undoWindow([]), null);
});

test('a split is flagged, because its transfer links sit on its parts', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25', is_parent: true }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /split/);
});

// --- #10: Actual ids recorded at write time, and the --apply plan built only on them ----------

test('a manifest line may carry the Actual id and a transfer mirror id after the imported_id', () => {
  assert.deepEqual(parseManifest('2026-11-25 a1 txn-1\n2026-11-28 b2+c3 txn-2 mir-2\n2026-11-29 d4\n'), [
    { date: '2026-11-25', id: 'a1', txnId: 'txn-1' },
    { date: '2026-11-28', id: 'b2+c3', txnId: 'txn-2', mirrorId: 'mir-2' },
    { date: '2026-11-29', id: 'd4' },
  ]);
});

// A fake api whose reads reflect its writes, as Actual's local budget does.
function fakeApi(seed = {}, { mirror = true, payeeAccount = {} } = {}) {
  const store = Object.fromEntries(Object.entries(seed).map(([a, l]) => [a, [...l]]));
  let n = 0;
  return {
    store,
    getTransactions: async (account) => [...(store[account] ?? [])],
    addTransactions: async (account, txns) => {
      for (const t of txns) {
        const id = `new-${++n}`;
        const row = { ...t, id, account };
        (store[account] ??= []).push(row);
        const target = payeeAccount[t.payee];
        if (target && mirror) {
          const m = { id: `new-${++n}`, account: target, date: t.date, amount: -t.amount, transfer_id: id };
          row.transfer_id = m.id;
          (store[target] ??= []).push(m);
        }
      }
      return 'ok';
    },
  };
}

test('recordWrite returns the Actual id of each row written, and the mirror Actual made for a transfer', async () => {
  const api = fakeApi({ A: [{ id: 'old-1', imported_id: 'x9', date: '2026-11-25' }] }, { payeeAccount: { 'xfer-b': 'B' } });
  const { result, lines } = await recordWrite(api, 'A', [
    { date: '2026-11-25', imported_id: 'a1', amount: -100 },
    { date: '2026-11-26', imported_id: 'b2+c3', amount: -500, payee: 'xfer-b' },
  ], { runTransfers: true }, { accountForPayee: (p) => ({ 'xfer-b': 'B' })[p] ?? null });
  assert.equal(result, 'ok');
  assert.deepEqual(lines, [
    { date: '2026-11-25', id: 'a1', txnId: 'new-1' },
    { date: '2026-11-26', id: 'b2+c3', txnId: 'new-2', mirrorId: 'new-3' },
  ]);
});

test('recordWrite records no Actual id when the read-back cannot pin the row to this write', async () => {
  // Already in the budget under the same imported_id before the write: the new row is the one
  // that was not there before, and only that one.
  const api = fakeApi({ A: [{ id: 'old-1', imported_id: 'a1', date: '2026-11-25' }] });
  const { lines } = await recordWrite(api, 'A', [{ date: '2026-11-25', imported_id: 'a1', amount: -1 }], {}, {});
  assert.deepEqual(lines, [{ date: '2026-11-25', id: 'a1', txnId: 'new-1' }]);
  // A writer whose reads never show the write (the CLI stub, or an api that failed silently):
  // the line stays list-only.
  const blind = { getTransactions: async () => [], addTransactions: async () => 'ok' };
  const r = await recordWrite(blind, 'A', [{ date: '2026-11-25', imported_id: 'a1', amount: -1 }], {}, {});
  assert.deepEqual(r.lines, [{ date: '2026-11-25', id: 'a1' }]);
});

test('recordWrite records no mirror when Actual linked the transfer to a row that was already there', async () => {
  const api = fakeApi({ B: [{ id: 'earlier', imported_id: 'e1', date: '2026-11-26' }] }, { mirror: false });
  const add = api.addTransactions;
  api.addTransactions = async (account, txns) => {
    await add(account, txns);
    const row = api.store[account].at(-1);
    row.transfer_id = 'earlier';
    api.store.B[0].transfer_id = row.id;
  };
  const { lines } = await recordWrite(api, 'A', [{ date: '2026-11-26', imported_id: 'b2+c3', amount: -5, payee: 'xfer-b' }],
    {}, { accountForPayee: () => 'B' });
  assert.deepEqual(lines, [{ date: '2026-11-26', id: 'b2+c3', txnId: 'new-1' }]);
});

const APPLY = parseManifest([
  '2026-11-25 a1 txn-1',
  '2026-11-26 b2+c3 txn-2 mir-2',
  '2026-11-27 d4',
].join('\n'));
const live = () => [
  { id: 'txn-1', imported_id: 'a1', date: '2026-11-25' },
  { id: 'txn-2', imported_id: 'b2+c3', date: '2026-11-26', transfer_id: 'mir-2' },
  { id: 'mir-2', imported_id: null, date: '2026-11-26', transfer_id: 'txn-2' },
  { id: 'other', imported_id: 'd4', date: '2026-11-27' },
];
const ids = (plan) => plan.remove.map((t) => t.id);

test('planApply deletes recorded ids only, one leg per transfer, and never a line with no Actual id', () => {
  const plan = planApply(APPLY, live(), { floor: '2026-11-01' });
  assert.deepEqual(ids(plan), ['txn-1', 'txn-2']);
  assert.equal(plan.unrecorded, 1);
  assert.ok(!ids(plan).includes('other'), 'matched by imported_id alone, so never deleted');
});

test('a re-import after an undo is a new Actual id, so re-applying the old manifest deletes nothing', () => {
  const plan = planApply(APPLY, [{ id: 'txn-9', imported_id: 'a1', date: '2026-11-25' }]);
  assert.deepEqual(ids(plan), []);
  assert.equal(plan.gone, 2);
});

test('planApply keeps a row that changed, is settled, or whose transfer reaches a row it did not create', () => {
  const cases = [
    ['imported id changed', (l) => { l[0].imported_id = 'zz'; }, /imported id/],
    ['reconciled', (l) => { l[0].reconciled = true; }, /reconciled/],
    ['on the floor', (l) => { l[0].date = '2026-11-01'; }, /floor/],
    ['linked to an older row', (l) => { l[1].transfer_id = 'old'; l.push({ id: 'old', transfer_id: 'txn-2', date: '2026-11-26' }); }, /other leg/],
    ['mirror reconciled', (l) => { l[2].reconciled = true; }, /other leg is reconciled/],
    ['mirror missing', (l) => { l.splice(2, 1); }, /other leg/],
    ['linked by hand after the run', (l) => { l[0].transfer_id = 'x'; }, /other leg/],
    ['unlinked after the run', (l) => { delete l[1].transfer_id; }, /no longer a transfer/],
    ['split with a transfer part', (l) => { l[0].is_parent = true; l[0].subtransactions = [{ id: 's1', transfer_id: 'y' }]; }, /split/],
  ];
  for (const [name, change, why] of cases) {
    const rows = live();
    change(rows);
    const plan = planApply(APPLY, rows, { floor: '2026-11-01' });
    const target = name.includes('mirror') || name.includes('older') || name.includes('unlinked') ? 'txn-2' : 'txn-1';
    assert.ok(!ids(plan).includes(target), `${name}: must not delete ${target}`);
    assert.match(plan.kept.find((k) => k.t.id === target)?.why ?? '', why, name);
  }
});

test('a split with no transfer part can go, since deleting the parent takes only its own parts', () => {
  const rows = live();
  rows[0].is_parent = true;
  rows[0].subtransactions = [{ id: 's1', category: 'c' }, { id: 's2', category: 'd' }];
  assert.ok(ids(planApply(APPLY, rows)).includes('txn-1'));
});
