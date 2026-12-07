import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileRefunds } from '../../src/tend/refunds.js';

// Actual stores a date with no time. The 03:00 purchase and 05:00 refund are both just
// 2026-11-25; sort_order is carried to show it is ignored. Amounts are made up.
const OPTS = { floor: '2026-11-01', today: '2026-11-30', claimPayer: 'TEST PAYER', windowDays: 60 };
const purchase = (over = {}) => ({ id: 'p', account: 'a1', date: '2026-11-25', sort_order: 300,
  amount: -1234, category: 'c1', imported_id: 'row-p', imported_payee: 'TEST MERCHANT',
  transfer_id: null, reconciled: false, notes: null, ...over });
const refund = (over = {}) => ({ id: 'r', account: 'a1', date: '2026-11-25', sort_order: 500,
  amount: 1234, category: null, imported_id: 'row-r', imported_payee: 'TEST MERCHANT',
  transfer_id: null, reconciled: false, notes: null, ...over });

test('files a refund under the latest earlier purchase from the same cleaned payee', () => {
  const older = purchase({ id: 'p0', date: '2026-11-20', category: 'c0' });
  const r = refund();
  const matches = fileRefunds([older, purchase(), r], OPTS);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].refund, r);
  assert.equal(matches[0].purchase.id, 'p');
  assert.equal(matches[0].purchase.category, 'c1');
});

// sort_order is not chronological: addTransactions gives a batch DECREASING values, and the human
// can reorder a day by hand. These values are the shape that misled a sort_order rule.
test('a same-day purchase counts by date alone, whatever its sort_order', () => {
  const older = purchase({ id: 'p0', date: '2026-11-20', category: 'c0' });
  const sameDay = purchase({ sort_order: 900 }); // "after" the refund's 500 by sort_order
  const matches = fileRefunds([older, sameDay, refund()], OPTS);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].purchase.category, 'c1');
});

test('purchases on the latest date that disagree on category leave the refund unfiled', () => {
  const a = purchase({ id: 'pa', sort_order: 100, category: 'c1' });
  const b = purchase({ id: 'pb', sort_order: 200, category: 'c2' });
  assert.equal(fileRefunds([a, b, refund()], OPTS).length, 0);
  const uncategorised = purchase({ id: 'pb', sort_order: 200, category: null });
  assert.equal(fileRefunds([a, uncategorised, refund()], OPTS).length, 0);
  // Agreeing ones are filed under the shared category.
  const same = purchase({ id: 'pb', sort_order: 200, category: 'c1' });
  const m = fileRefunds([a, same, refund()], OPTS);
  assert.equal(m.length, 1);
  assert.equal(m[0].purchase.category, 'c1');
});

test('a purchase dated after the refund is never the one refunded', () => {
  const later = purchase({ date: '2026-11-26' });
  assert.equal(fileRefunds([later, refund()], OPTS).length, 0);
});

test('matches across raw and cleaned payee spellings', () => {
  const p = purchase({ imported_payee: 'Acme* A-A111 Singapore SG' });
  const r = refund({ imported_payee: 'Acme* A-A222 SINGAPORE', payee_name: 'Acme' });
  assert.equal(fileRefunds([p, r], OPTS).length, 1);
  // A row from before the cleaner carries no imported_payee; its payee name is the raw text.
  const old = purchase({ imported_payee: null, payee_name: 'Acme* A-A333 Singapore SG' });
  assert.equal(fileRefunds([old, r], OPTS).length, 1);
});

test('skips when the purchase is uncategorised, smaller than the refund, older than 60 days, '
  + 'or on another account', () => {
  const cases = {
    uncategorised: purchase({ category: null }),
    smaller: purchase({ amount: -1000 }),
    'older than 60 days': purchase({ date: '2026-09-20' }),
    'another account': purchase({ account: 'a2' }),
    'another payee': purchase({ imported_payee: 'OTHER MERCHANT' }),
    'a credit, not a purchase': purchase({ amount: 1234 }),
  };
  for (const [name, p] of Object.entries(cases)) {
    assert.equal(fileRefunds([p, refund()], OPTS).length, 0, name);
  }
});

test('the latest earlier purchase decides: an uncategorised latest one skips the refund', () => {
  const older = purchase({ id: 'p0', date: '2026-11-20', category: 'c0' });
  assert.equal(fileRefunds([older, purchase({ category: null }), refund()], OPTS).length, 0);
});

test('a purchase exactly 60 days earlier still counts', () => {
  const p = purchase({ date: '2026-09-26' });
  assert.equal(fileRefunds([p, refund()], OPTS).length, 1);
});

test('never files a credit from the claim payer', () => {
  const p = purchase({ imported_payee: 'TEST PAYER' });
  const r = refund({ imported_payee: 'TEST PAYER' });
  assert.equal(fileRefunds([p, r], OPTS).length, 0);
  // The raw bank text cleans to the payer, so it is still the payer.
  const raw = refund({ imported_payee: 'TEST PAYER Singapore SG' });
  assert.equal(fileRefunds([purchase({ imported_payee: 'TEST PAYER' }), raw], OPTS).length, 0);
  // Nor when the bank spells it in another case than the setting.
  const lower = refund({ imported_payee: 'test payer' });
  assert.equal(fileRefunds([purchase({ imported_payee: 'test payer' }), lower], OPTS).length, 0);
  // Control: with no payer configured the same pair is an ordinary refund.
  assert.equal(fileRefunds([p, r], { ...OPTS, claimPayer: null }).length, 1);
});

test('ignores refunds that are categorised, transfers, reconciled or on or before the floor', () => {
  const cases = {
    categorised: refund({ category: 'c9' }),
    transfer: refund({ transfer_id: 't' }),
    reconciled: refund({ reconciled: true }),
    'on the floor': refund({ date: '2026-11-01' }),
    'before the floor': refund({ date: '2026-10-30' }),
    'a hand entry, no imported_id': refund({ imported_id: null }),
    'a split parent': refund({ is_parent: true, subtransactions: [{ amount: 1234 }] }),
    'older than 60 days before today': refund({ date: '2026-09-30' }),
  };
  // Each refund sits a day after a purchase that would otherwise match, so only the refund's own
  // field stops it. The floor moves down for the 60-day case so the window alone decides it.
  const dayBefore = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
  for (const [name, r] of Object.entries(cases)) {
    const opts = name.startsWith('older') ? { ...OPTS, floor: '2026-08-01' } : OPTS;
    const p = purchase({ date: dayBefore(r.date) });
    assert.equal(fileRefunds([p, r], opts).length, 0, name);
  }
  // The control: the same shape with nothing wrong is filed.
  assert.equal(fileRefunds([purchase({ date: '2026-11-01' }), refund({ date: '2026-11-02' })], OPTS)
    .length, 1);
});

test('a dated purchase on the floor can still be the one refunded; it is only read', () => {
  const p = purchase({ date: '2026-11-01' });
  assert.equal(fileRefunds([p, refund()], OPTS).length, 1);
});
