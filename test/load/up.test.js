// Up rows in the loader: booked in the account's own AUD with no conversion, moves between your own
// accounts booked once with both legs, and the reconciliation floor for a purchase that settles late.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadRows, inScope, fxDatesFor } from '../../src/load/load.js';
import { rowId } from '../../src/row.js';

delete process.env.BASE_CURRENCY;

const MAPPING = { 'up-spend': 'ACT_UP', 'up-save': 'ACT_SAVERS', 'up-save2': 'ACT_SAVERS', main: 'ACT_TRUST' };
const RULE = { ...MAPPING, 'up-transfer:Test Bank': 'ACT_OTHER' };

let n = 0;
const up = (over) => {
  const ref = over.ref ?? `t${n += 1}`;
  const amount = over.amount ?? '-10.00';
  const account = over.account ?? 'up-spend';
  return { id: rowId('up', ref, account), source: 'up', account, date: '2026-01-10T01:00:00.000Z',
    amount, currency: 'AUD', payee: 'Test Cafe', type: 'card', raw_ref: ref,
    charged: over.charged ?? amount, charged_currency: 'AUD',
    settled: over.settled ?? over.date ?? '2026-01-10T01:00:00.000Z', ...over };
};
const move = (over) => up({ type: 'own_transfer', payee: 'Transfer', ...over });

// A budget that remembers, and does what Actual does with a transfer payee: writes the other leg.
function budget() {
  const txns = [];
  let id = 0;
  return {
    txns,
    getTransactions: async (acct, from, to) => txns.filter((t) => t.acct === acct && t.date >= from && t.date <= to),
    addTransactions: async (acct, list) => {
      for (const t of list) {
        const a = { ...t, acct, id: `x${id += 1}` };
        txns.push(a);
        if (t.payee?.startsWith('to:')) {
          const b = { acct: t.payee.slice(3), id: `x${id += 1}`, date: t.date, amount: -t.amount, transfer_id: a.id };
          a.transfer_id = b.id;
          txns.push(b);
        }
      }
    },
    updateTransaction: async (tid, fields) => Object.assign(txns.find((t) => t.id === tid), fields),
    deleteTransaction: async (tid) => txns.splice(txns.findIndex((t) => t.id === tid), 1),
    sum: (acct) => txns.filter((t) => t.acct === acct).reduce((s, t) => s + t.amount, 0),
    count: (acct) => txns.filter((t) => t.acct === acct).length,
  };
}
const noRate = () => { throw new Error('an Up row must never ask for a rate'); };
const load = (rows, b, mapping = MAPPING, opts = {}) =>
  loadRows(rows, mapping, b, noRate, { transferPayeeFor: (a) => `to:${a}`, upStartDate: '2026-01-01', ...opts });

// --- currency ---------------------------------------------------------------------------------

test('an AUD row in an SGD budget is written as its own AUD figure, with no conversion', async () => {
  const b = budget();
  const rows = [up({ amount: '-4.50' })];
  assert.deepEqual(fxDatesFor(rows), [], 'and the rate service is never needed');
  const r = await load(rows, b);
  assert.equal(b.txns[0].amount, -450);
  assert.equal(b.txns[0].notes, null);
  assert.equal(r.converted, 0);
});

test('a foreign purchase is written at what Up charged, with the original in the note', async () => {
  const b = budget();
  await load([up({ amount: '-1053698.77', currency: 'IDR', charged: '-107.92' })], b);
  assert.equal(b.txns[0].amount, -10792);
  assert.equal(b.txns[0].notes, 'IDR 1053698.77');
});

test('a rerun writes nothing', async () => {
  const b = budget();
  const rows = [up({}), move({ amount: '-5.00', transfer_account: 'up-save' })];
  await load(rows, b);
  const before = b.txns.length;
  const r = await load(rows, b);
  assert.equal(r.imported, 0);
  assert.equal(b.txns.length, before);
});

// --- moves between Up accounts ----------------------------------------------------------------

const halves = (amount = '50.00', over = {}) => [
  move({ ref: `out${amount}`, amount: `-${amount}`, account: 'up-spend', transfer_account: 'up-save', ...over }),
  move({ ref: `in${amount}`, amount, account: 'up-save', transfer_account: 'up-spend', ...over }),
];

test('both halves of a move become one transfer with two legs', async () => {
  const b = budget();
  const [out, into] = halves();
  const r = await load([into, out], b);
  assert.equal(r.transfers, 1);
  assert.equal(b.sum('ACT_UP'), -5000);
  assert.equal(b.sum('ACT_SAVERS'), 5000);
  assert.equal(b.txns.length, 2);
  assert.equal(b.txns[0].imported_id, `${out.id}+${into.id}`);
});

test('a round-up, which Up reports on the Saver alone, still moves both balances', async () => {
  // Up hides the Spending side of a round-up inside the purchase it belongs to.
  const b = budget();
  await load([up({ amount: '-4.50' }),
    move({ ref: 'ru', amount: '0.50', account: 'up-save', transfer_account: 'up-spend' })], b);
  assert.equal(b.sum('ACT_UP'), -500);
  assert.equal(b.sum('ACT_SAVERS'), 50);
});

test('equal moves inside two minutes are all booked, none refused as ambiguous', async () => {
  const b = budget();
  const rows = [...halves('0.50'),
    move({ ref: 'ru1', amount: '0.50', account: 'up-save', transfer_account: 'up-spend' }),
    move({ ref: 'ru2', amount: '0.50', account: 'up-save', transfer_account: 'up-spend' })];
  await load(rows, b);
  assert.equal(b.sum('ACT_SAVERS'), 150);
  assert.equal(b.sum('ACT_UP'), -150);
  await load(rows, b);
  assert.equal(b.sum('ACT_SAVERS'), 150, 'and again on the next run');
});

test('a second half seen only by a later run is not booked twice, in either order', async () => {
  for (const first of [0, 1]) {
    const b = budget();
    const pair = halves();
    await load([pair[first]], b);
    assert.equal(b.sum('ACT_SAVERS'), 5000, 'one half is enough to book it');
    await load(pair, b);
    assert.equal(b.sum('ACT_SAVERS'), 5000);
    assert.equal(b.sum('ACT_UP'), -5000);
    await load(pair, b);
    assert.equal(b.txns.length, 2);
  }
});

test('a late equal round-up nearer in time than the booked half is still booked', async () => {
  const b = budget();
  const at = (sec) => ({ date: `2026-01-10T01:00:${sec}.000Z` });
  const out = move({ ref: 'o', amount: '-0.50', transfer_account: 'up-save', ...at('00') });
  const into = move({ ref: 'i', amount: '0.50', account: 'up-save', transfer_account: 'up-spend', ...at('30') });
  const late = move({ ref: 'l', amount: '0.50', account: 'up-save', transfer_account: 'up-spend', ...at('05') });
  await load([out, into], b);
  await load([out, into, late], b);
  assert.equal(b.sum('ACT_SAVERS'), 100);
});

test('a move between two Savers held in one Actual account writes nothing', async () => {
  const b = budget();
  const r = await load([
    move({ ref: 'a', amount: '-20.00', account: 'up-save', transfer_account: 'up-save2' }),
    move({ ref: 'b', amount: '20.00', account: 'up-save2', transfer_account: 'up-save' })], b);
  assert.equal(b.txns.length, 0);
  assert.equal(r.withinAccount, 2, 'counted, never silent');
});

test('a move to a Saver that is not mapped is an ordinary row, and is reported', async () => {
  const b = budget();
  const plain = [];
  const r = await load([move({ amount: '-20.00', transfer_account: 'up-closed' })], b, RULE,
    { onPlainMove: (m) => plain.push(m) });
  assert.equal(b.txns.length, 1);
  assert.equal(b.txns[0].payee, undefined);
  assert.equal(r.plainMoves, 1);
  assert.equal(plain[0].amount, -2000);
});

// --- moves to a bank with no feed ---------------------------------------------------------------

const bank = (over) => up({ type: 'transfer_out', payee: 'Test Bank', amount: '-200.00', ...over });

test('a bank transfer matching an up-transfer key is a transfer to that account, both ways', async () => {
  const b = budget();
  const r = await load([bank({}), bank({ amount: '75.00', type: 'transfer_in' })], b, RULE);
  assert.equal(r.transfers, 2);
  assert.equal(b.sum('ACT_OTHER'), 12500);
  assert.equal(b.sum('ACT_UP'), -12500);
  assert.equal(r.plainMoves, 0);
});

test('the raw bank text matches too, ignoring case', async () => {
  const b = budget();
  await load([bank({ payee: 'A Person', bank_text: 'FROM TEST BANK 1' })], b, RULE);
  assert.equal(b.count('ACT_OTHER'), 1);
});

test('a card purchase at a shop sharing the name is spending, not a transfer', async () => {
  const b = budget();
  await load([up({ payee: 'Test Bank Centre Cafe' })], b, RULE);
  assert.equal(b.count('ACT_OTHER'), 0);
  assert.equal(b.count('ACT_UP'), 1);
});

test('only Up rows are matched', async () => {
  const b = budget();
  await load([{ ...bank({ account: 'main' }), source: 'trust', currency: 'SGD', charged: undefined, settled: undefined }], b, RULE);
  assert.equal(b.count('ACT_OTHER'), 0);
});

test('text matching two keys for different accounts is refused, not guessed', async () => {
  const b = budget();
  await load([bank({})], b, { ...RULE, 'up-transfer:bank': 'ACT_TRUST' });
  assert.equal(b.txns.length, 1);
  assert.equal(b.txns[0].payee, undefined);
});

test('with no up-transfer key a bank transfer is an ordinary row, and the run says so once', async () => {
  const b = budget();
  const plain = [];
  const opts = { onPlainMove: (m) => plain.push(m) };
  const rows = [bank({ ref: 'mv' }), up({ ref: 'cf' })];
  const r = await load(rows, b, MAPPING, opts);
  assert.equal(b.txns.length, 2);
  assert.equal(r.plainMoves, 1, 'the card purchase is not one');
  assert.equal(plain[0].payee, 'Test Bank');
  const again = await load(rows, b, MAPPING, opts);
  assert.equal(again.plainMoves, 0, 'only for a row this run wrote');
});

// --- the floor --------------------------------------------------------------------------------

const LATE = { ref: 'late-settle', date: '2026-01-10T01:00:00.000Z', settled: '2026-01-22T01:00:00.000Z' };

test('a purchase under the floor that settled after it is written on its settlement day', async () => {
  // Held when that day was reconciled, so it was never in the feed. Dropping it would lose it for good.
  const b = budget();
  const rows = [up(LATE)];
  assert.equal(inScope(rows, '2026-01-15').length, 1);
  await load(rows, b, MAPPING, { reconciledThrough: '2026-01-15' });
  assert.equal(b.txns[0].date, '2026-01-22', 'never dated inside the reconciled period');
});

test('settled under the floor too is skipped', () => {
  assert.equal(inScope([up(LATE)], '2026-01-22').length, 0);
});

test('a row written on its purchase day is not written again when the floor passes that day', async () => {
  const b = budget();
  const rows = [up(LATE)];
  await load(rows, b, MAPPING, { reconciledThrough: '2026-01-01' });
  assert.equal(b.txns[0].date, '2026-01-10');
  const r = await load(rows, b, MAPPING, { reconciledThrough: '2026-01-12' });
  assert.equal(r.imported, 0);
  assert.equal(b.txns.length, 1);
});

// --- Up never enters the Trust and UOB pairing -------------------------------------------------

const trust = (over) => ({ id: `tr${n += 1}`, source: 'trust', account: 'main', date: '2026-01-10T01:00:00.000Z',
  amount: '10.00', currency: 'SGD', payee: 'Test Person', type: 'transfer_in', raw_ref: `<${n}@x>`, ...over });

test('an Up purchase in SGD is not paired with an unrelated SGD credit elsewhere', async () => {
  const b = budget();
  const r = await load([up({ amount: '-10.00', currency: 'SGD', charged: '-11.85' }), trust({})], b);
  assert.equal(r.transfers, 0);
  assert.equal(b.sum('ACT_UP'), -1185);
  assert.equal(b.sum('ACT_TRUST'), 1000);
  assert.ok(b.txns.every((t) => !t.transfer_id));
});

test('an Up payee that names a licensed account number is not a transfer', async () => {
  const b = budget();
  await load([up({ type: 'transfer_out', payee: 'A Person a/c ending 0000' })], b,
    { ...MAPPING, '0000': 'ACT_TRUST', 'no-inbound-alert:0000': 'ACT_TRUST' });
  assert.equal(b.count('ACT_TRUST'), 0);
});

// --- a move that is already in the budget --------------------------------------------------------

const hand = (b, { from = 'ACT_UP', to = 'ACT_SAVERS', amount = 5000, date = '2026-01-10', id = `h${n += 1}`, ...over } = {}) => {
  b.txns.push({ acct: from, id, date, amount: -amount, transfer_id: `${id}m`, notes: 'mine', ...over });
  b.txns.push({ acct: to, id: `${id}m`, date, amount, transfer_id: id });
  return b.txns.at(-2);
};

test('a transfer already entered by hand takes the id, keeps its edits, and is not doubled', async () => {
  for (const rows of [halves(), [halves()[1]]]) {
    const b = budget();
    const mine = hand(b, { date: '2026-01-08' });
    const moves = [];
    const r = await load(rows, b, MAPPING, { onAdoptMove: (m) => moves.push(m) });
    assert.equal(b.txns.length, 2);
    assert.equal(r.adopted, 1);
    assert.equal(r.imported, 0);
    assert.equal(moves[0].hand.date, '2026-01-08');
    const leg = b.txns.find((t) => t.imported_id);
    assert.ok(rows.every((x) => leg.imported_id.includes(x.id)));
    assert.equal(mine.notes, 'mine');
    assert.equal(mine.date, '2026-01-08');
    const again = await load(rows, b);
    assert.equal(again.adopted + again.imported, 0);
    assert.equal(b.txns.length, 2);
  }
});

test('a bank move matched by text adopts a hand-entered transfer too', async () => {
  const b = budget();
  hand(b, { to: 'ACT_OTHER', amount: 20000 });
  const r = await load([bank({})], b, RULE);
  assert.equal(r.adopted, 1);
  assert.equal(b.txns.length, 2);
});

test('the opposite direction, another amount, another account or an eighth day is not a match', async () => {
  for (const over of [{ from: 'ACT_SAVERS', to: 'ACT_UP' }, { amount: 4999 }, { to: 'ACT_OTHER' }, { date: '2026-01-02' }]) {
    const b = budget();
    hand(b, over);
    const r = await load(halves(), b);
    assert.equal(r.transfers, 1, JSON.stringify(over));
    assert.equal(b.txns.length, 4);
  }
});

test('two hand-entered candidates are reported and nothing is written', async () => {
  const b = budget();
  hand(b, {});
  hand(b, { date: '2026-01-11' });
  const seen = [];
  const r = await load(halves(), b, MAPPING, { onMoveProblem: (p) => seen.push(p) });
  assert.equal(b.txns.length, 4);
  assert.ok(b.txns.every((t) => !t.imported_id));
  assert.equal(r.moveProblems, 1);
  assert.equal(seen[0].reason, 'several');
});

test('one hand entry stands for one move: the nearer takes it, the other is booked', async () => {
  const b = budget();
  hand(b, { date: '2026-01-10' });
  const later = halves('50.00', { date: '2026-01-14T01:00:00.000Z' }).map((r) => ({ ...r, id: `z${r.id}` }));
  const r = await load([...later, ...halves()], b);
  assert.equal(r.adopted, 1);
  assert.equal(r.transfers, 1);
  assert.equal(b.sum('ACT_SAVERS'), 10000);
});

test('a reconciled hand-entered transfer counts as the move and is not edited', async () => {
  const b = budget();
  hand(b, { reconciled: true });
  const r = await load(halves(), b);
  assert.equal(b.txns.length, 2);
  assert.ok(b.txns.every((t) => !t.imported_id));
  assert.equal(r.adopted, 0);
});

test('a hand-entered transfer below the floor is used by its own move, not by a later equal one', async () => {
  const b = budget();
  hand(b, { date: '2026-01-10' });
  const later = halves('50.00', { date: '2026-01-14T01:00:00.000Z' }).map((r) => ({ ...r, id: `z${r.id}` }));
  const r = await load([...halves(), ...later], b, MAPPING, { reconciledThrough: '2026-01-11' });
  assert.equal(r.adopted, 0);
  assert.equal(r.transfers, 1);
  assert.equal(b.sum('ACT_SAVERS'), 10000);
});

test('an unlinked row holding the id is reported by name, and nothing is written', async () => {
  for (const which of [0, 1]) {
    const b = budget();
    const pair = halves();
    const acct = which ? 'ACT_SAVERS' : 'ACT_UP';
    b.txns.push({ acct, id: 'edited', date: '2026-01-10', amount: which ? 5000 : -5000,
      imported_id: pair[which].id, category: 'c' });
    const seen = [];
    const r = await load(pair, b, MAPPING, { onMoveProblem: (p) => seen.push(p) });
    assert.equal(b.txns.length, 1);
    assert.equal(b.txns[0].category, 'c');
    assert.equal(r.moveProblems, 1);
    assert.equal(seen[0].reason, 'unlinked');
    assert.equal(seen[0].ids[0], 'edited');
    assert.equal(seen[0].payee, 'Transfer');
  }
});

// --- midnight and the floor ----------------------------------------------------------------------

const midnight = () => [
  move({ ref: 'mo', amount: '-50.00', transfer_account: 'up-save', date: '2026-01-10T23:59:30+08:00' }),
  move({ ref: 'mi', amount: '50.00', account: 'up-save', transfer_account: 'up-spend', date: '2026-01-11T00:00:20+08:00' })];

test('a move across midnight is not booked again once its first day is reconciled', async () => {
  for (const first of [[0, 1], [0], [1]]) {
    const b = budget();
    const pair = midnight();
    await load(first.map((i) => pair[i]), b, MAPPING, { reconciledThrough: '2026-01-09' });
    assert.equal(b.txns.length, 2);
    const r = await load(pair, b, MAPPING, { reconciledThrough: '2026-01-10' });
    assert.equal(b.txns.length, 2, `first run saw ${first}`);
    assert.equal(r.imported, 0);
  }
});

test('nor when the first day holds it as a hand-entered transfer', async () => {
  const b = budget();
  hand(b, { reconciled: true });
  await load(midnight(), b, MAPPING, { reconciledThrough: '2026-01-10' });
  assert.equal(b.txns.length, 2);
});

test('a move across midnight that is in no form booked is written on the open day', async () => {
  const b = budget();
  await load(midnight(), b, MAPPING, { reconciledThrough: '2026-01-10' });
  assert.equal(b.txns.length, 2);
  assert.ok(b.txns.every((t) => t.date === '2026-01-11'));
});

test('an Up row is booked on the calendar day Up shows, in the timestamp\'s own offset', async () => {
  const b = budget();
  await load([up({ date: '2026-01-10T01:00:00+11:00' })], b);
  assert.equal(b.txns[0].date, '2026-01-10');
});

test('an equal round-up days later is booked, not taken for the first one', async () => {
  // The loader writes a round-up from the Saver, so the Spending side it mirrors carries no id.
  const b = budget();
  const ru = (ref, date) => move({ ref, amount: '0.50', account: 'up-save', transfer_account: 'up-spend', date });
  const first = ru('r1', '2026-01-10T10:00:00+11:00');
  await load([first], b);
  const r = await load([first, ru('r2', '2026-01-12T10:00:00+11:00')], b);
  assert.equal(r.adopted, 0);
  assert.equal(b.sum('ACT_SAVERS'), 100);
});

test('a second equal move inside two minutes of a booked one keeps its own halves', async () => {
  const b = budget();
  const at = (sec) => ({ date: `2026-01-10T10:00:${sec}+11:00` });
  const out = (ref, sec) => move({ ref, amount: '-50.00', transfer_account: 'up-save', ...at(sec) });
  const into = (ref, sec) => move({ ref, amount: '50.00', account: 'up-save', transfer_account: 'up-spend', ...at(sec) });
  const booked = [out('o1', '00'), into('i1', '30')];
  await load(booked, b);
  await load([...booked, into('i2', '05'), out('o2', '50')], b);
  assert.equal(b.sum('ACT_SAVERS'), 10000);
});

test('a hand-entered transfer eight days off is no match even when that day was read', async () => {
  const b = budget();
  hand(b, { date: '2026-01-02' });
  const r = await load([...halves(), up({ date: '2026-01-05T10:00:00+11:00' })], b);
  assert.equal(r.adopted, 0);
  assert.equal(r.transfers, 1);
});

// --- entries from before the start date ----------------------------------------------------------

// Weekly equal transfers are the case that breaks matching by amount and nearness: last week's hand
// entry is inside the window of this week's move.
const weekly = (day, kind) => {
  const at = { date: `2026-03-${day}T09:00:00+11:00` };
  const out = move({ ref: `wo${day}`, amount: '-23.00', transfer_account: 'up-save', ...at });
  const into = move({ ref: `wi${day}`, amount: '23.00', account: 'up-save', transfer_account: 'up-spend', ...at });
  if (kind === 'pair') return [out, into];
  if (kind === 'saver only') return [into];
  return [bank({ ref: `wb${day}`, amount: '-23.00', ...at })];
};
const START = { upStartDate: '2026-03-08' };

test('three weekly transfers around the start date: both balances are right after every run', async () => {
  for (const kind of ['pair', 'saver only', 'bank']) {
    const other = kind === 'bank' ? 'ACT_OTHER' : 'ACT_SAVERS';
    const b = budget();
    hand(b, { to: other, amount: 2300, date: '2026-03-01' });
    const runs = [
      // [rows so far, reconciled through, transfers that have really happened]
      [['08'], '2026-02-20', 2],
      [['08'], '2026-02-20', 2],
      [['08'], '2026-03-01', 2], // the first week reconciled part way
      [['08', '15'], '2026-03-01', 3],
      [['08', '15'], '2026-03-08', 3],
      [['08', '15'], '2026-03-15', 3],
    ];
    for (const [i, [days, floor, happened]] of runs.entries()) {
      if (floor >= '2026-03-01') b.txns.filter((t) => t.date <= floor).forEach((t) => { t.reconciled = true; });
      const r = await load(days.flatMap((d) => weekly(d, kind)), b, RULE, { ...START, reconciledThrough: floor });
      assert.equal(b.sum('ACT_UP'), -2300 * happened, `${kind}, run ${i + 1}`);
      assert.equal(b.sum(other), 2300 * happened, `${kind}, run ${i + 1}`);
      assert.equal(r.moveProblems, 0, `${kind}, run ${i + 1}`);
    }
  }
});

test('the same three weeks when he kept logging by hand past the start date', async () => {
  const b = budget();
  for (const day of ['01', '08', '15']) hand(b, { amount: 2300, date: `2026-03-${day}` });
  const rows = ['08', '15', '22'].flatMap((d) => weekly(d, 'pair'));
  for (let run = 1; run <= 3; run += 1) {
    await load(rows, b, MAPPING, { ...START, reconciledThrough: '2026-02-20' });
    assert.equal(b.sum('ACT_SAVERS'), 2300 * 4, `run ${run}`);
    assert.equal(b.sum('ACT_UP'), -2300 * 4, `run ${run}`);
  }
});

test('an entry before the start date is listed for a look and changes nothing', async () => {
  const b = budget();
  hand(b, { id: 'old', amount: 2300, date: '2026-03-01' });
  hand(b, { id: 'far', amount: 2300, date: '2026-02-20' });
  hand(b, { id: 'diff', amount: 2200, date: '2026-03-02' });
  const listed = [];
  const r = await load(weekly('08', 'pair'), b, MAPPING, { ...START, onOldHand: (h) => listed.push(h.hand.id) });
  assert.deepEqual(listed, ['old']);
  assert.equal(r.adopted, 0);
  assert.equal(r.transfers, 1);
});

test('an ordinary Up purchase never takes a hand entry from before the start date', async () => {
  const b = budget();
  b.txns.push({ acct: 'ACT_UP', id: 'coffee', date: '2026-03-05', amount: -450 });
  await load([up({ amount: '-4.50', date: '2026-03-08T09:00:00+11:00' })], b, MAPPING, START);
  assert.equal(b.sum('ACT_UP'), -900);
  assert.equal(b.txns[0].imported_id, undefined);
});

test('and still takes one from the start date on', async () => {
  const b = budget();
  b.txns.push({ acct: 'ACT_UP', id: 'coffee', date: '2026-03-08', amount: -450 });
  const r = await load([up({ amount: '-4.50', date: '2026-03-09T09:00:00+11:00' })], b, MAPPING, START);
  assert.equal(r.adopted, 1);
  assert.equal(b.txns.length, 1);
});

test('Up rows with no start date are refused before anything is read or written', async () => {
  const b = budget();
  await assert.rejects(load([up({})], b, MAPPING, { upStartDate: null }), /UP_START_DATE/);
  assert.equal(b.txns.length, 0);
});

// --- booked, but not as this move ----------------------------------------------------------------

test('a move booked to the wrong account is reported on later runs and left alone', async () => {
  const b = budget();
  const wrong = { ...MAPPING, 'up-transfer:Test Bank': 'ACT_TRUST', other: 'ACT_OTHER' };
  const row = bank({});
  await load([row], b, wrong);
  assert.equal(b.count('ACT_TRUST'), 1);
  for (let run = 0; run < 2; run += 1) {
    const seen = [];
    const r = await load([row], b, RULE, { onMoveProblem: (p) => seen.push(p) });
    assert.equal(b.txns.length, 2);
    assert.equal(r.moveProblems, 1);
    assert.equal(r.alreadyPresent, 0);
    assert.equal(seen[0].reason, 'mismatch');
    assert.deepEqual(seen[0].ids, [b.txns[0].id]);
  }
});

test('so is one with another amount, or the opposite direction', async () => {
  for (const change of [(t) => { t.amount = Math.sign(t.amount) * 4900; }, (t) => { t.amount = -t.amount; }]) {
    const b = budget();
    await load(halves(), b);
    b.txns.forEach(change);
    const before = JSON.stringify(b.txns);
    const r = await load(halves(), b);
    assert.equal(r.moveProblems, 1);
    assert.equal(JSON.stringify(b.txns), before);
  }
});

test('two equal moves on one day and one hand entry: one is matched, the other booked', async () => {
  const b = budget();
  hand(b, { amount: 2300, date: '2026-03-08' });
  const second = weekly('08', 'pair').map((r) => ({ ...r, id: `z${r.id}`, date: '2026-03-08T15:00:00+11:00' }));
  const r = await load([...weekly('08', 'pair'), ...second], b, MAPPING, START);
  assert.equal(r.adopted, 1);
  assert.equal(b.sum('ACT_SAVERS'), 4600);
});
