import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaim, openClaims, claimStates, planPayout, findPayouts } from '../../src/tend/claims.js';

// Made-up rows and amounts throughout. A spend is negative, a payout positive, all in cents.
let n = 0;
const spend = (amount, notes, over = {}) => ({ id: `s${n++}`, account: 'a1', date: '2026-11-10',
  amount, category: 'c-spend', notes, ...over });
const payout = (amount, over = {}) => ({ id: `p${n++}`, account: 'a1', date: '2026-11-28', amount,
  category: null, imported_id: `row-${n}`, imported_payee: 'EXAMPLE PAYER PTE LTD', notes: null, ...over });
const claim = (cents, clm = String(n), over = {}) => {
  const txn = spend(-cents, `CLM${clm}`, over);
  return { txn, clm, cents };
};

test('parseClaim reads CLM numbers loosely', () => {
  assert.deepEqual(parseClaim('CLM1234'), { clm: '1234', claimedCents: null });
  assert.deepEqual(parseClaim('clm 1234 claimed 26'), { clm: '1234', claimedCents: 2600 });
  assert.deepEqual(parseClaim('CLM77 claimed 18.50'), { clm: '77', claimedCents: 1850 });
  assert.deepEqual(parseClaim('Refund offset CLM1234'), { clm: '1234', claimedCents: null });
  assert.equal(parseClaim('nothing here'), null);
  assert.equal(parseClaim(null), null);
  assert.equal(parseClaim(''), null);
});

test('parseClaim reads the whole claimed amount, thousands commas and all', () => {
  const cents = (notes) => parseClaim(notes).claimedCents;
  assert.equal(cents('CLM7 claimed 1,250.00'), 125000);
  assert.equal(cents('CLM7 claimed 1250'), 125000);
  assert.equal(cents('CLM7 claimed 26'), 2600);
  assert.equal(cents('CLM7 claimed 26.5'), 2650);
  assert.equal(cents('CLM7 claimed 12,345,678.9'), 1234567890);
  // Punctuation that ends the token, including the `; ` tend appends its own notes with.
  assert.equal(cents('CLM7 claimed 26.00; paid 2026-11-20'), 2600);
  assert.equal(cents('CLM7 claimed 26.'), 2600);
  assert.equal(cents('CLM7 claimed 1,250.00, taxi'), 125000);
});

test('parseClaim marks a claimed token that is not an amount invalid', () => {
  for (const notes of ['CLM7 claimed 12,50', 'CLM7 claimed SGD 26', 'CLM7 claimed 1.234',
    'CLM7 claimed 1,2345', 'CLM7 claimed ,250', 'CLM7 claimed 26..00']) {
    assert.deepEqual(parseClaim(notes), { clm: '7', claimedCents: null, invalid: true }, notes);
  }
});

test('openClaims skips notes carrying the paid marker', () => {
  const open = spend(-500, 'CLM1');
  const paid = spend(-500, 'CLM1 paid 2026-12-04');
  const claimed = spend(-1840, 'taxi; CLM9 claimed 18.50');
  const plain = spend(-500, 'lunch');
  // A credit is never a claim, even with a CLM note.
  const credit = spend(500, 'Refund offset CLM55');
  const claims = openClaims([open, paid, claimed, plain, credit]);
  assert.deepEqual(claims.map((c) => [c.txn.id, c.clm, c.cents]),
    [[open.id, '1', 500], [claimed.id, '9', 1850]]);
});

test('openClaims reads a claim on a line of a split purchase, never a line of a payout', () => {
  const kid = { id: 'k1', parent_id: 'sp', is_child: true, account: 'a1', date: '2026-11-10',
    amount: -300, category: 'c-spend', notes: 'CLM4' };
  const splitPurchase = { id: 'sp', account: 'a1', date: '2026-11-10', amount: -900,
    is_parent: true, notes: 'CLM4 dinner', subtransactions: [kid,
      { id: 'k2', parent_id: 'sp', is_child: true, amount: -600, category: 'c-other', notes: null }] };
  // A payout already split, with a gap line that is negative because less was claimed than spent.
  const splitPayout = { id: 'po', account: 'a1', date: '2026-11-20', amount: 2000, is_parent: true,
    subtransactions: [
      { id: 'g1', parent_id: 'po', is_child: true, amount: 2400, category: 'c-spend', notes: 'Refund offset CLM5' },
      { id: 'g2', parent_id: 'po', is_child: true, amount: -400, category: 'c-claims',
        notes: 'CLM5 claimed 20.00 vs 24.00 spent' }] };
  const claims = openClaims([splitPurchase, splitPayout]);
  assert.deepEqual(claims.map((c) => [c.txn.id, c.clm, c.cents]), [['k1', '4', 300]]);
});

// The recovery for a split whose `paid` mark did not land: the split's own `Refund offset CLM<n>`
// line is the record that the claim was repaid.
test('a claim a split already repaid is not open, and is listed to have its marker written', () => {
  const repaid = spend(-2400, 'CLM5', { id: 'sp5' });
  const other = spend(-700, 'CLM6', { id: 'sp6' });
  const splitPayout = { id: 'po', account: 'a1', date: '2026-11-20', amount: 2400, is_parent: true,
    subtransactions: [{ id: 'g1', parent_id: 'po', is_child: true, amount: 2400, category: 'c-spend',
      notes: 'Refund offset CLM5' }] };
  const { open, unmarked } = claimStates([repaid, other, splitPayout]);
  assert.deepEqual(open.map((c) => c.txn.id), ['sp6']);
  assert.deepEqual(unmarked.map((c) => [c.txn.id, c.clm, c.paidOn]), [['sp5', '5', '2026-11-20']]);
  assert.deepEqual(openClaims([repaid, other, splitPayout]).map((c) => c.txn.id), ['sp6']);
});

test('a spend noted with a CLM number is not its own proof of repayment', () => {
  // The spend's notes, and a split purchase's own lines, are negative: never the record.
  const own = spend(-900, 'Refund offset CLM8 for the client', { id: 'own' });
  assert.deepEqual(claimStates([own]).unmarked, []);
  assert.deepEqual(openClaims([own]).map((c) => c.txn.id), ['own']);
});

// A payout the human split by hand records its claims in whatever words they typed. Any line of a
// split credit from the claim payer whose note names CLM<n> is the record that claim n was repaid,
// dated by that line.
const PAYER = 'Example Payer Pte Ltd';
const handSplit = (kids, over = {}) => ({ id: 'hp', account: 'a1', date: '2026-11-21', amount: 5000,
  imported_payee: 'EXAMPLE PAYER PTE LTD', is_parent: true, ...over,
  subtransactions: kids.map((k, i) => ({ id: `hk${i}`, parent_id: over.id ?? 'hp', is_child: true,
    date: '2026-11-21', category: 'c-x', ...k })) });

test('a hand-split payer credit naming CLM<n> in any wording marks the claim repaid, by that line\'s date', () => {
  const boat = spend(-2000, 'CLM123', { id: 's123' });
  const trip = spend(-3000, 'CLM124 taxi', { id: 's124' });
  const other = spend(-700, 'CLM125', { id: 's125' });
  const payout = handSplit([{ amount: 2000, notes: 'CLM123 Boat' },
    { amount: 3000, notes: 'Travel allowance CLM124', date: '2026-11-22' }]);
  const { open, unmarked } = claimStates([boat, trip, other, payout], { claimPayer: PAYER });
  assert.deepEqual(open.map((c) => c.txn.id), ['s125']);
  assert.deepEqual(unmarked.map((c) => [c.txn.id, c.paidOn]), [['s123', '2026-11-21'], ['s124', '2026-11-22']]);
});

test('a line with no date of its own takes the split credit\'s date', () => {
  const boat = spend(-2000, 'CLM123', { id: 's123' });
  const payout = handSplit([{ amount: 2000, notes: 'CLM123 Boat', date: undefined }], { date: '2026-11-23' });
  assert.deepEqual(claimStates([boat, payout], { claimPayer: PAYER }).unmarked.map((c) => c.paidOn),
    ['2026-11-23']);
});

test('only a split credit from the claim payer counts: a split purchase, another payer, or no payer set does not', () => {
  const boat = () => spend(-2000, 'CLM123', { id: 's123' });
  const cases = {
    'a split purchase': [handSplit([{ amount: -2000, notes: 'CLM123 Boat' }], { amount: -2000 }), PAYER],
    'another payer': [handSplit([{ amount: 2000, notes: 'CLM123 Boat' }], { imported_payee: 'SOMEONE ELSE' }), PAYER],
    'no payer set': [handSplit([{ amount: 2000, notes: 'CLM123 Boat' }]), null],
  };
  for (const [name, [row, claimPayer]] of Object.entries(cases)) {
    const { open, unmarked } = claimStates([boat(), row], { claimPayer });
    // (A split purchase's own CLM line is a claim spend in its own right, so it is open too.)
    assert.ok(open.some((c) => c.txn.id === 's123'), name);
    assert.deepEqual(unmarked, [], name);
  }
});

// "claimed" with no amount the parser can read: the human meant a figure, so the claim is invalid
// rather than taken at the spend.
test('parseClaim marks the word claimed with no amount invalid', () => {
  for (const notes of ['CLM7 claimed', 'CLM7 claimed ', 'CLM7 claimed;', 'CLM7 claimed, taxi',
    'claimed CLM7', 'CLM7 Claimed: see receipt']) {
    assert.deepEqual(parseClaim(notes), { clm: '7', claimedCents: null, invalid: true }, notes);
  }
  // A word that only contains it is not the word.
  assert.deepEqual(parseClaim('CLM7 unclaimed taxi'), { clm: '7', claimedCents: null });
});

test('an invalid claimed amount still makes an open claim, flagged invalid', () => {
  const [c] = openClaims([spend(-900, 'CLM8 claimed 9,00', { id: 'bad' })]);
  assert.equal(c.txn.id, 'bad');
  assert.equal(c.invalid, true);
});

test('splits the one exact subset', () => {
  const a = claim(11245, '11');
  const b = claim(20000, '12');
  const c = claim(4000, '13');
  const plan = planPayout(payout(31245), [a, b, c], { cap: 20 });
  assert.equal(plan.kind, 'split');
  assert.equal(plan.remainderCents, 0);
  assert.deepEqual(plan.lines.map((l) => [l.amount, l.category, l.note, l.claim]), [
    [11245, 'c-spend', 'Refund offset CLM11', a],
    [20000, 'c-spend', 'Refund offset CLM12', b],
  ]);
});

test('adds a gap line when the claimed amount differs from the spend', () => {
  const txn = spend(-1840, 'CLM9 claimed 18.50', { category: 'c-boat' });
  const [c] = openClaims([txn]);
  const plan = planPayout(payout(1850), [c], { cap: 20 });
  assert.equal(plan.kind, 'split');
  assert.deepEqual(plan.lines.map((l) => [l.amount, l.category, l.note, l.claim]), [
    [1840, 'c-boat', 'Refund offset CLM9', c],
    [10, null, 'CLM9 claimed 18.50 vs 18.40 spent', c],
  ]);
});

// The claim payer also pays the salary, so a payout the open claims fall short of is classified,
// with the shortfall, and given no lines to write.
test('classifies a shortfall as a remainder, with nothing to write', () => {
  const plan = planPayout(payout(15430), [claim(1430, '21'), claim(4000, '22')], { cap: 20 });
  assert.equal(plan.kind, 'remainder');
  assert.equal(plan.remainderCents, 10000);
  assert.deepEqual(plan.lines, []);
});

test('refuses two exact subsets', () => {
  const plan = planPayout(payout(300), [claim(100), claim(200), claim(300)], { cap: 20 });
  assert.equal(plan.kind, 'ambiguous');
  assert.deepEqual(plan.lines, []);
});

test('refuses past the cap', () => {
  const claims = Array.from({ length: 21 }, (_, i) => claim(100 + i));
  assert.equal(planPayout(payout(100), claims, { cap: 20 }).kind, 'overcap');
  // At the cap the search runs, and still finds the one exact subset.
  assert.equal(planPayout(payout(100), claims.slice(0, 20), { cap: 20 }).kind, 'split');
});

test('none when open claims exceed the payout and nothing fits exactly', () => {
  const plan = planPayout(payout(1000), [claim(700), claim(600)], { cap: 20 });
  assert.equal(plan.kind, 'none');
  assert.deepEqual(plan.lines, []);
  assert.equal(plan.remainderCents, 0);
});

// With nothing noted yet, the payout is a salary or the claim notes are not typed yet.
test('none when there are no open claims at all', () => {
  assert.equal(planPayout(payout(1000), [], { cap: 20 }).kind, 'none');
});

test('the amounts are compared in cents, not floats', () => {
  const txn = spend(-1010, 'CLM3 claimed 10.20');
  const plan = planPayout(payout(1020), openClaims([txn]), { cap: 20 });
  assert.equal(plan.kind, 'split');
  assert.deepEqual(plan.lines.map((l) => l.amount), [1010, 10]);
});

test('findPayouts takes positive, uncategorised, unsplit, unsettled credits from the payer', () => {
  const opts = { floor: '2026-11-01', claimPayer: 'Example Payer Pte Ltd' };
  const good = payout(1000);
  const raw = payout(1000, { imported_payee: null, payee_name: 'EXAMPLE PAYER PTE LTD SINGAPORE' });
  const rows = [good, raw,
    payout(1000, { category: 'c1' }),
    payout(1000, { reconciled: true }),
    payout(1000, { date: '2026-11-01' }),
    payout(1000, { is_parent: true, subtransactions: [{ id: 'x' }] }),
    payout(1000, { transfer_id: 't' }),
    payout(-1000),
    payout(1000, { imported_payee: 'SOMEONE ELSE' }),
  ];
  assert.deepEqual(findPayouts(rows, opts).map((t) => t.id), [good.id, raw.id]);
  assert.deepEqual(findPayouts(rows, { ...opts, claimPayer: null }), []);
});
