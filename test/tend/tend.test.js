import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendNote, refundPass, claimPass, countLine } from '../../src/tend/tend.js';

// Made-up rows: one purchase and the refund that offsets it.
const TXNS = [
  { id: 'p', account: 'a1', date: '2026-11-25', sort_order: 1, amount: -1234, category: 'c1',
    imported_id: 'row-p', imported_payee: 'TEST MERCHANT', notes: null },
  { id: 'r', account: 'a1', date: '2026-11-25', sort_order: 2, amount: 1234, category: null,
    imported_id: 'row-r', imported_payee: 'TEST MERCHANT', notes: 'from the bank' },
];

function fakeApi() {
  const calls = [];
  return {
    calls,
    updateTransaction: async (...args) => { calls.push(['updateTransaction', ...args]); },
    addTransactions: async (...args) => { calls.push(['addTransactions', ...args]); },
  };
}
const ctx = (over = {}) => {
  const lines = [];
  return { lines, dryRun: false, floor: '2026-11-01', today: '2026-11-30', claimPayer: null,
    local: (l) => lines.push(l), ...over };
};

test('appendNote joins with "; " and does not lead with one', () => {
  assert.equal(appendNote(null, 'Refund offset'), 'Refund offset');
  assert.equal(appendNote('', 'Refund offset'), 'Refund offset');
  assert.equal(appendNote('from the bank', 'Refund offset'), 'from the bank; Refund offset');
  // The human's notes are kept exactly, spacing included.
  assert.equal(appendNote('  kept as typed  ', 'Refund offset'), '  kept as typed  ; Refund offset');
});

test('a real run files the refund under the purchase category and appends the note', async () => {
  const api = fakeApi();
  const c = ctx();
  const r = await refundPass(TXNS, api, c);
  assert.deepEqual(r, { refunds: 1, changed: 1 });
  assert.deepEqual(api.calls, [['updateTransaction', 'r',
    { category: 'c1', notes: 'from the bank; Refund offset' }]]);
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], /^REFUND 2026-11-25 1234 a1 r under p category c1$/);
});

test('a dry run reports WOULD FILE and calls no write', async () => {
  const api = fakeApi();
  const c = ctx({ dryRun: true });
  const r = await refundPass(TXNS, api, c);
  assert.deepEqual(r, { refunds: 1, changed: 0 });
  assert.deepEqual(api.calls.filter(([m]) => m === 'updateTransaction' || m === 'addTransactions'), []);
  assert.match(c.lines[0], /^WOULD FILE 2026-11-25 1234 a1 r under p category c1$/);
});

test('the count line names every pass, with wise skipped until the balance pass runs', () => {
  assert.equal(countLine({ refunds: 2 }), 'tend: 2 refund(s), 0 claim(s) split, 0 notice(s), wise skipped');
  assert.equal(countLine({ refunds: 1, claims: 3, notices: 1, wise: 'ok' }),
    'tend: 1 refund(s), 3 claim(s) split, 1 notice(s), wise ok');
});

// --- the claims pass -----------------------------------------------------------------------------
// Made-up rows: two claimed spends and the payout that repays both, one claimed above its spend.

const CLAIM_ROWS = () => [
  { id: 's1', account: 'a1', date: '2026-11-05', amount: -3000, category: 'c-food', notes: 'CLM101' },
  { id: 's2', account: 'a2', date: '2026-11-06', amount: -1840, category: 'c-boat',
    notes: 'CLM102 claimed 18.50' },
  { id: 'po', account: 'a1', date: '2026-11-20', amount: 4850, category: null, imported_id: 'row-po',
    imported_payee: 'EXAMPLE PAYER PTE LTD', notes: null },
];
const claimCtx = (over = {}) => {
  const notices = [];
  return { ...ctx({ claimPayer: 'Example Payer Pte Ltd', claimsCategory: 'c-claims',
    notice: (l) => notices.push(l), ...over }), notices };
};

test('a real run splits the payout, marks each claim paid and reports CLAIM SPLIT', async () => {
  const api = fakeApi();
  const c = claimCtx();
  const r = await claimPass(CLAIM_ROWS(), api, c);
  assert.deepEqual(r, { claims: 1, notices: 0, changed: 1, marked: 0 });
  // The split first, then the marks: see the recovery tests below.
  assert.deepEqual(api.calls, [
    ['updateTransaction', 'po', { subtransactions: [
      { amount: 3000, category: 'c-food', notes: 'Refund offset CLM101' },
      { amount: 1840, category: 'c-boat', notes: 'Refund offset CLM102' },
      { amount: 10, category: 'c-claims', notes: 'CLM102 claimed 18.50 vs 18.40 spent' },
    ] }],
    ['updateTransaction', 's1', { notes: 'CLM101; paid 2026-11-20' }],
    ['updateTransaction', 's2', { notes: 'CLM102 claimed 18.50; paid 2026-11-20' }],
  ]);
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], /^CLAIM SPLIT 2026-11-20 4850 a1 po split: /);
  assert.deepEqual(c.notices, []);
});

test('a dry run reports WOULD SPLIT and calls no write', async () => {
  const api = fakeApi();
  const c = claimCtx({ dryRun: true });
  const r = await claimPass(CLAIM_ROWS(), api, c);
  assert.deepEqual(r, { claims: 1, notices: 0, changed: 0, marked: 0 });
  assert.deepEqual(api.calls, []);
  assert.match(c.lines[0], /^WOULD SPLIT 2026-11-20 4850 a1 po split: /);
});

test('the pass is skipped when no claim payer is set', async () => {
  const api = fakeApi();
  const c = claimCtx({ claimPayer: null });
  assert.deepEqual(await claimPass(CLAIM_ROWS(), api, c), { claims: 0, notices: 0, changed: 0, marked: 0 });
  assert.deepEqual([api.calls, c.lines, c.notices], [[], [], []]);
});

// Ruling R17: the claim payer also pays the salary. A salary credit arriving while claims are
// open is a payout the claims fall short of, and splitting it would file most of a salary under
// the claims category and mark claims paid that the salary did not repay.
test('a remainder is left: no split, no claim marked paid, one money-free notice', async () => {
  const rows = CLAIM_ROWS();
  rows[2].amount = 14850;
  const api = fakeApi();
  const c = claimCtx();
  const r = await claimPass(rows, api, c);
  assert.deepEqual(r, { claims: 0, notices: 1, changed: 0, marked: 0 });
  assert.deepEqual(api.calls, []);
  assert.deepEqual(c.lines, []);
  assert.deepEqual(c.notices, ['notice: claim payout left for you (remainder)']);
});

test('a salary-sized credit from the claim payer with claims open is not written', async () => {
  const rows = CLAIM_ROWS();
  rows[2].amount = 612345;
  const api = fakeApi();
  const c = claimCtx();
  const r = await claimPass(rows, api, c);
  assert.deepEqual(r, { claims: 0, notices: 1, changed: 0, marked: 0 });
  assert.deepEqual(api.calls, []);
  assert.deepEqual(c.notices, ['notice: claim payout left for you (remainder)']);
  // The claims stay open for the payout that does repay them, later in the same run.
  rows.push({ ...rows[2], id: 'po2', date: '2026-11-27', imported_id: 'row-po2', amount: 4850 });
  const c2 = claimCtx();
  const api2 = fakeApi();
  assert.deepEqual(await claimPass(rows, api2, c2), { claims: 1, notices: 1, changed: 1, marked: 0 });
  assert.equal(api2.calls[0][1], 'po2');
});

for (const [name, change, reason] of [
  ['ambiguous', (rows) => rows.push({ id: 's3', account: 'a1', date: '2026-11-07', amount: -4850,
    category: 'c-food', notes: 'CLM103' }), 'ambiguous'],
  ['none', (rows) => { rows[2].amount = 1000; }, 'none'],
  ['overcap', (rows) => { for (let i = 0; i < 20; i += 1) rows.push({ id: `x${i}`, account: 'a1',
    date: '2026-11-08', amount: -(500 + i), category: 'c-food', notes: `CLM${200 + i}` }); }, 'overcap'],
  // A claim on settled history cannot be marked paid, so its payout is not split either.
  ['settled', (rows) => { rows[0].date = '2026-10-30'; }, 'settled'],
  ['reconciled', (rows) => { rows[1].reconciled = true; }, 'settled'],
  // A claimed amount that is not an amount makes every payout it could be part of unsafe.
  ['invalid claim', (rows) => { rows[1].notes = 'CLM102 claimed 18,5'; }, 'invalid claim'],
  // The word claimed with no amount at all is just as unreadable.
  ['claimed, no amount', (rows) => { rows[1].notes = 'CLM102 claimed'; }, 'invalid claim'],
  // Ruling: a line that needs the claims category, with none resolved, is never left uncategorised.
  ['no claims category', null, 'no claims category'],
]) {
  test(`a payout left for the human (${name}) is not written and raises a notice`, async () => {
    const rows = CLAIM_ROWS();
    if (change) change(rows);
    const api = fakeApi();
    const c = claimCtx(change ? {} : { claimsCategory: null });
    const r = await claimPass(rows, api, c);
    assert.deepEqual(r, { claims: 0, notices: 1, changed: 0, marked: 0 });
    assert.deepEqual(api.calls, []);
    assert.deepEqual(c.lines, []);
    assert.deepEqual(c.notices, [`notice: claim payout left for you (${reason})`]);
  });
}

test('a claim repaid by one payout is not offered to the next in the same run', async () => {
  const rows = CLAIM_ROWS();
  rows.push({ ...rows[2], id: 'po2', date: '2026-11-25', imported_id: 'row-po2', amount: 3000 });
  const api = fakeApi();
  const c = claimCtx({ dryRun: true });
  const r = await claimPass(rows, api, c);
  // The second credit finds no open claim left, so it is ordinary pay: silent (ruling R18).
  assert.deepEqual(r, { claims: 1, notices: 0, changed: 0, marked: 0 });
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], / po split: /);
  assert.deepEqual(c.notices, []);
});

// Ruling R18: the claim payer also pays the monthly salary. With no open claim at all, a credit
// from it is that salary, and a notice would alert every day until it is categorised.
test('a payer credit with no open claims is ordinary pay: no write, no notice', async () => {
  const rows = CLAIM_ROWS().slice(2);
  rows[0].amount = 612345;
  const api = fakeApi();
  const c = claimCtx();
  assert.deepEqual(await claimPass(rows, api, c), { claims: 0, notices: 0, changed: 0, marked: 0 });
  assert.deepEqual([api.calls, c.lines, c.notices], [[], [], []]);
});

test('a payer credit when every open claim is already noted paid is ordinary pay too', async () => {
  const rows = CLAIM_ROWS();
  rows[0].notes = 'CLM101 paid 2026-10-20';
  rows[1].notes = 'CLM102 claimed 18.50; paid 2026-10-20';
  const c = claimCtx();
  assert.deepEqual(await claimPass(rows, fakeApi(), c), { claims: 0, notices: 0, changed: 0, marked: 0 });
  assert.deepEqual(c.notices, []);
});

test('a spend dated after the payout is not a claim it repays', async () => {
  const rows = CLAIM_ROWS();
  rows[0].date = '2026-11-21';
  const c = claimCtx({ dryRun: true });
  await claimPass(rows, fakeApi(), c);
  // Both claims together fit exactly, but only the earlier one is offered, so it falls short.
  assert.deepEqual(c.lines, []);
  assert.deepEqual(c.notices, ['notice: claim payout left for you (remainder)']);
});

// Review fix: a claimed spend with no category goes back under the claims category, as the gap
// line does, rather than leaving the payout.
test('a claim line whose spend has no category takes the claims category', async () => {
  const rows = CLAIM_ROWS();
  rows[0].category = null;
  const api = fakeApi();
  const r = await claimPass(rows, api, claimCtx());
  assert.deepEqual(r, { claims: 1, notices: 0, changed: 1, marked: 0 });
  assert.deepEqual(api.calls[0][2].subtransactions[0],
    { amount: 3000, category: 'c-claims', notes: 'Refund offset CLM101' });
});

test('an uncategorised spend with no claims category resolved leaves the payout, with a notice', async () => {
  const rows = CLAIM_ROWS();
  rows[0].category = null;
  rows[1].notes = 'CLM102';
  rows[2].amount = 4840;
  const api = fakeApi();
  const c = claimCtx({ claimsCategory: null });
  assert.deepEqual(await claimPass(rows, api, c), { claims: 0, notices: 1, changed: 0, marked: 0 });
  assert.deepEqual(api.calls, []);
  assert.deepEqual(c.notices, ['notice: claim payout left for you (no claims category)']);
});

// --- interrupted writes ---------------------------------------------------------------------------
// The api call that fails, and what the budget then holds for the next run to read.

function failingApi(failOn) {
  const api = fakeApi();
  return { calls: api.calls, updateTransaction: async (id, fields) => {
    if (failOn(id, fields)) throw new Error('write failed');
    api.calls.push(['updateTransaction', id, fields]);
  } };
}
function afterWrites(rows, calls) {
  const byId = new Map(rows.map((t) => [t.id, { ...t }]));
  for (const [, id, fields] of calls) {
    const t = byId.get(id);
    if (fields.subtransactions) {
      Object.assign(t, { is_parent: true, subtransactions: fields.subtransactions.map((l, i) => ({
        id: `${id}-${i}`, parent_id: id, is_child: true, account: t.account, date: t.date, ...l })) });
    } else Object.assign(t, fields);
  }
  return [...byId.values()];
}

test('a split that fails to write marks nothing paid, and the next run splits normally', async () => {
  const rows = CLAIM_ROWS();
  const api = failingApi((id, f) => id === 'po' && f.subtransactions);
  await assert.rejects(claimPass(rows, api, claimCtx()), /write failed/);
  assert.deepEqual(api.calls, []);
  const next = fakeApi();
  const r = await claimPass(afterWrites(rows, api.calls), next, claimCtx());
  assert.deepEqual(r, { claims: 1, notices: 0, changed: 1, marked: 0 });
  assert.equal(next.calls[0][1], 'po');
  assert.deepEqual(next.calls.slice(1).map((c) => c[1]), ['s1', 's2']);
});

test('a paid mark that fails after the split is repaired next run, and the claim is not re-matched', async () => {
  const rows = CLAIM_ROWS();
  const api = failingApi((id) => id === 's2');
  await assert.rejects(claimPass(rows, api, claimCtx()), /write failed/);
  assert.deepEqual(api.calls.map((c) => c[1]), ['po', 's1']);

  // Next run: the split and the first mark landed. A new payer credit equal to the unmarked
  // claim must not take it, since the split already repaid it.
  const state = afterWrites(rows, api.calls);
  state.push({ ...rows[2], id: 'po2', date: '2026-11-25', imported_id: 'row-po2', amount: 1850 });
  const next = fakeApi();
  const c = claimCtx();
  const r = await claimPass(state, next, c);
  assert.deepEqual(r, { claims: 0, notices: 0, changed: 1, marked: 1 });
  assert.deepEqual(next.calls, [
    ['updateTransaction', 's2', { notes: 'CLM102 claimed 18.50; paid 2026-11-20' }]]);
  assert.deepEqual(c.lines, ['CLAIM MARKED s2 paid 2026-11-20']);
  assert.deepEqual(c.notices, []);

  // A dry run reports the repair and writes nothing.
  const dry = fakeApi();
  const d = claimCtx({ dryRun: true });
  assert.deepEqual(await claimPass(state, dry, d), { claims: 0, notices: 0, changed: 0, marked: 1 });
  assert.deepEqual(dry.calls, []);
  assert.deepEqual(d.lines, ['WOULD MARK s2 paid 2026-11-20']);
});

test('a repaid claim on settled history is not re-marked', async () => {
  const rows = CLAIM_ROWS();
  const state = afterWrites(rows, [['updateTransaction', 'po', { subtransactions: [
    { amount: 3000, category: 'c-food', notes: 'Refund offset CLM101' }] }]]);
  state[0].reconciled = true;
  const api = fakeApi();
  const r = await claimPass(state, api, claimCtx());
  assert.equal(r.marked, 0);
  assert.ok(!api.calls.some((c) => c[1] === 's1'), JSON.stringify(api.calls));
});

// A payout split by hand, with its lines worded freely, repaid the claims it names: the spend's
// missing `paid` marker is written with the date of the split, and the claim is not offered again.
test('a hand-split payer credit naming a claim repairs that claim\'s paid marker, and it is not re-matched', async () => {
  const rows = [
    { id: 's1', account: 'a1', date: '2026-11-05', amount: -3000, category: 'c-food', notes: 'CLM101' },
    { id: 'hp', account: 'a1', date: '2026-11-20', amount: 3000, imported_id: 'row-hp',
      imported_payee: 'EXAMPLE PAYER PTE LTD', is_parent: true, subtransactions: [
        { id: 'hk', parent_id: 'hp', is_child: true, date: '2026-11-20', amount: 3000, category: 'c-food',
          notes: 'Travel allowance CLM101' }] },
    // A later credit of the same amount: were the claim still open it would be split against it.
    { id: 'po2', account: 'a1', date: '2026-11-25', amount: 3000, category: null, imported_id: 'row-po2',
      imported_payee: 'EXAMPLE PAYER PTE LTD', notes: null },
  ];
  const api = fakeApi();
  const c = claimCtx();
  const r = await claimPass(rows, api, c);
  assert.deepEqual(api.calls, [['updateTransaction', 's1', { notes: 'CLM101; paid 2026-11-20' }]]);
  assert.deepEqual(c.lines, ['CLAIM MARKED s1 paid 2026-11-20']);
  assert.deepEqual(r, { claims: 0, notices: 0, changed: 1, marked: 1 });
  assert.deepEqual(c.notices, []);
});
