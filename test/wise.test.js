import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wiseRows, fetchWise } from '../src/sources/wise.js';

// Field names confirmed against the live API 2026-07-28 by probing it (scripts/probe-wise.js),
// since Wise's published docs are JS-rendered and return nothing to a plain fetch.
const STATEMENT = {
  transactions: [
    { referenceNumber: 'TRX-1', date: '2026-07-26T10:48:50.000Z', type: 'DEBIT',
      amount: { value: -275.60, currency: 'SGD' }, totalFees: { value: 0, currency: 'SGD' },
      details: { description: 'Sent money to ACME LTD' } },
    { referenceNumber: 'TRX-2', date: '2026-07-20T02:00:00.000Z', type: 'CREDIT',
      amount: { value: 1000.00, currency: 'SGD' }, totalFees: { value: 0, currency: 'SGD' },
      details: { description: 'Received money' } },
  ],
};

test('maps debits and credits, preserving sign', () => {
  const rows = wiseRows(STATEMENT, 'wise-sgd');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].amount, '-275.60');
  assert.equal(rows[1].amount, '1000.00');
});

test('amounts are strings with two decimal places', () => {
  for (const r of wiseRows(STATEMENT, 'wise-sgd')) {
    assert.equal(typeof r.amount, 'string');
    assert.match(r.amount, /^-?\d+\.\d{2}$/);
  }
});

test('row id derives from the Wise reference, not the array position', () => {
  const a = wiseRows(STATEMENT, 'wise-sgd')[0];
  const b = wiseRows({ transactions: [STATEMENT.transactions[0]] }, 'wise-sgd')[0];
  assert.equal(a.id, b.id);
});

test('the account label is carried through, so each balance is a distinct account', () => {
  assert.equal(wiseRows(STATEMENT, 'wise-aud')[0].account, 'wise-aud');
});

test('currency comes from the transaction, never assumed', () => {
  const aud = { transactions: [{ ...STATEMENT.transactions[0],
    amount: { value: -10, currency: 'AUD' } }] };
  assert.equal(wiseRows(aud, 'wise-aud')[0].currency, 'AUD');
});

test('an empty statement yields no rows', () => {
  assert.deepEqual(wiseRows({ transactions: [] }, 'wise-sgd'), []);
});

test('a statement with no transactions key yields no rows', () => {
  assert.deepEqual(wiseRows({}, 'wise-sgd'), []);
});

test('a missing description does not produce an empty payee', () => {
  const bare = { transactions: [{ referenceNumber: 'X', date: '2026-07-01T00:00:00.000Z',
    amount: { value: -1, currency: 'SGD' } }] };
  assert.equal(wiseRows(bare, 'wise-sgd')[0].payee, '(no description)');
});

test('dates are ISO 8601', () => {
  assert.match(wiseRows(STATEMENT, 'wise-sgd')[0].date, /^\d{4}-\d{2}-\d{2}T/);
});

// --- transport ------------------------------------------------------------------------
// A DNS EAI_AGAIN from the LAN resolver killed a whole run on 2026-07-29. Node surfaces it
// as `TypeError: fetch failed`, which is a rejection rather than a response, so none of the
// res.ok handling above ever saw it.

// Serves the three shapes fetchWise walks: profiles, balances, then a statement per balance.
function wiseApi(url) {
  if (url.endsWith('/v1/profiles')) return [{ id: 42, type: 'personal' }];
  if (url.includes('/balances?')) return [{ id: 7, currency: 'SGD' }];
  return STATEMENT;
}

function stubFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = real; };
}

// The retry window is 31s of real sleeping (1s doubling to 16s), and a suite that takes that long to
// prove a loop counts is a suite that stops being run. The backoff arithmetic itself is
// asserted in retry.test.js; here only the attempt counts matter.
function stubSleep() {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => real(fn, 0);
  return () => { globalThis.setTimeout = real; };
}

test('a transient network failure is retried rather than fatal', async () => {
  let attempts = 0;
  const unsleep = stubSleep();
  const restore = stubFetch(async (url) => {
    attempts += 1;
    if (attempts === 1) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => wiseApi(url) };
  });
  try {
    const rows = await fetchWise({ token: 't', since: '2026-07-20', until: '2026-07-28' });
    assert.equal(rows.length, 2, 'the retried call must still deliver its rows');
    assert.ok(attempts > 1, 'the failed attempt must have been retried');
  } finally { restore(); unsleep(); }
});

test('retries are bounded — a real outage still fails, naming the cause', async () => {
  let attempts = 0;
  const unsleep = stubSleep();
  const restore = stubFetch(async () => {
    attempts += 1;
    throw new TypeError('fetch failed');
  });
  try {
    await assert.rejects(
      () => fetchWise({ token: 't', since: '2026-07-20' }),
      /unreachable after \d+ attempts/,
      'the raw undici stack is unreadable in a Discord alert; the message has to say what broke',
    );
    assert.equal(attempts, 6, `bounded, not a hang: ${attempts} attempts`);
  } finally { restore(); unsleep(); }
});

test('an HTTP error is NOT retried — a 403 allowlist does not heal in a second', async () => {
  let attempts = 0;
  const restore = stubFetch(async () => {
    attempts += 1;
    return { ok: false, status: 403, json: async () => ({}) };
  });
  try {
    await assert.rejects(() => fetchWise({ token: 't', since: '2026-07-20' }), /403/);
    assert.equal(attempts, 1, 'retrying a 403 only delays the report of a real problem');
  } finally { restore(); }
});

// A card refund carries its debit's referenceNumber. Hashing the reference alone gave both legs
// one id, so Actual kept the debit and dropped the refund as already present (2026-09-04 and
// 2026-11-25). The refund gets its own id; the debit keeps the id it was imported under.
const CARD_PAIR = {
  transactions: [
    { referenceNumber: 'CARD-123', date: '2026-11-25T03:00:00.000Z', type: 'DEBIT',
      amount: { value: -2.92, currency: 'SGD' }, details: { description: 'Card transaction' } },
    { referenceNumber: 'CARD-123', date: '2026-11-25T05:00:00.000Z', type: 'CREDIT',
      amount: { value: 2.92, currency: 'SGD' }, details: { description: 'Card refund' } },
  ],
};

test('a card refund sharing its debit reference gets a distinct id', () => {
  const [debit, refund] = wiseRows(CARD_PAIR, 'wise-sgd');
  assert.notEqual(debit.id, refund.id);
});

test('the card debit keeps the id it has always had', () => {
  const [debit] = wiseRows(CARD_PAIR, 'wise-sgd');
  const alone = wiseRows({ transactions: [CARD_PAIR.transactions[0]] }, 'wise-sgd')[0];
  assert.equal(debit.raw_ref, 'CARD-123');
  assert.equal(debit.id, alone.id);
});

test('the refund id does not depend on the debit being in the same window', () => {
  const [, withDebit] = wiseRows(CARD_PAIR, 'wise-sgd');
  const alone = wiseRows({ transactions: [CARD_PAIR.transactions[1]] }, 'wise-sgd')[0];
  assert.equal(withDebit.id, alone.id);
});

test('non-card credits keep their reference unchanged', () => {
  assert.equal(wiseRows(STATEMENT, 'wise-sgd')[1].raw_ref, 'TRX-2');
});

// Two partial refunds against one purchase share its reference too (review, 2026-12-07).
test('two refunds of one purchase get distinct ids, stable across windows', () => {
  const second = { referenceNumber: 'CARD-123', date: '2026-11-28T01:00:00.000Z', type: 'CREDIT',
    amount: { value: 1.00, currency: 'SGD' }, details: { description: 'Card refund' } };
  const all = wiseRows({ transactions: [...CARD_PAIR.transactions, second] }, 'wise-sgd');
  assert.equal(new Set(all.map((r) => r.id)).size, 3);
  const later = wiseRows({ transactions: [second] }, 'wise-sgd')[0];
  assert.equal(all[2].id, later.id);
});

test('two credits booked at the same instant with different amounts stay distinct', () => {
  const at = '2026-11-28T01:00:00.000Z';
  const credit = (v) => ({ referenceNumber: 'CARD-9', date: at, type: 'CREDIT',
    amount: { value: v, currency: 'SGD' }, details: { description: 'Card refund' } });
  const [a, b] = wiseRows({ transactions: [credit(1.0), credit(2.5)] }, 'wise-sgd');
  assert.notEqual(a.id, b.id);
});

// With no `until`, every currency's statement must end at one instant, taken once, so an entry
// booked between two statement calls is not inside one balance's window and outside another's.
test('without until, every statement shares one end time', async () => {
  const ends = [];
  const realNow = Date.now;
  let tick = Date.parse('2026-07-28T00:00:00Z');
  Date.now = () => (tick += 1000);
  const restore = stubFetch(async (url) => {
    if (url.includes('/statement.json')) ends.push(new URL(url).searchParams.get('intervalEnd'));
    if (url.endsWith('/v1/profiles')) return { ok: true, status: 200, json: async () => [{ id: 42, type: 'personal' }] };
    if (url.includes('/balances?')) {
      return { ok: true, status: 200, json: async () => [{ id: 6, currency: 'AUD' }, { id: 7, currency: 'SGD' },
        { id: 8, currency: 'USD' }] };
    }
    return { ok: true, status: 200, json: async () => ({ transactions: [] }) };
  });
  try {
    await fetchWise({ token: 't', since: '2026-07-20' });
    assert.equal(ends.length, 3);
    assert.equal(new Set(ends).size, 1, ends.join(' '));
  } finally { restore(); Date.now = realNow; }
});

// --- the SGD balance, for tend's balance check ------------------------------------------------
// The figure tend compares is the end balance of the SGD statement the extract ingested, not a
// second fetch made later: a debit settling between the two would read as a gap and be written off.
// The statement's endOfStatementBalance counts completed entries only, the set actual-mail imports,
// so a pending card hold cannot look like a gap (checked live on 2026-12-07: it equals the balance
// endpoint's amount).
function balanceApi(statement, seen = [], { failUsd = false } = {}) {
  return async (url) => {
    seen.push(url);
    if (url.endsWith('/v1/profiles')) return { ok: true, status: 200, json: async () => [{ id: 42, type: 'personal' }] };
    if (url.includes('/balances?')) {
      return { ok: true, status: 200,
        json: async () => [{ id: 6, currency: 'AUD' }, { id: 7, currency: 'SGD' }, { id: 8, currency: 'USD' }] };
    }
    if (url.includes('currency=USD') && failUsd) return { ok: false, status: 500, json: async () => ({}) };
    if (url.includes('currency=SGD')) return { ok: true, status: 200, json: async () => statement };
    return { ok: true, status: 200, json: async () => ({ transactions: [] }) };
  };
}
const fetchBalance = async (opts = {}) => {
  const got = [];
  await fetchWise({ token: 't', since: '2026-07-20', until: '2026-07-28', onSgdBalance: (c) => got.push(c), ...opts });
  return got;
};

test('the SGD balance comes from the SGD statement the rows came from, in cents', async () => {
  const seen = [];
  const restore = stubFetch(balanceApi({ endOfStatementBalance: { value: 123.45, currency: 'SGD' },
    transactions: [] }, seen));
  try {
    assert.deepEqual(await fetchBalance(), [12345]);
    const statements = seen.filter((u) => u.includes('/statement.json'));
    assert.equal(statements.length, 3, 'one statement per currency, and no second SGD fetch');
    const sgd = statements.find((u) => u.includes('currency=SGD'));
    assert.match(sgd, /balance-statements\/7\/statement\.json\?currency=SGD&/);
    assert.match(sgd, /intervalStart=2026-07-20T00:00:00\.000Z&intervalEnd=2026-07-28T00:00:00\.000Z/);
  } finally { restore(); }
});

test('the cents carry no float error', async () => {
  // 0.29 * 100 is 28.999999999999996 in floating point.
  for (const [value, cents] of [[0.29, 29], [-0.07, -7], [1005.1, 100510], [0, 0]]) {
    const restore = stubFetch(balanceApi({ endOfStatementBalance: { value, currency: 'SGD' } }));
    try { assert.deepEqual(await fetchBalance(), [cents]); } finally { restore(); }
  }
});

test('a statement with no end balance gives no figure, and the rows still come back', async () => {
  const restore = stubFetch(balanceApi(STATEMENT));
  try {
    const got = [];
    const rows = await fetchWise({ token: 't', since: '2026-07-20', until: '2026-07-28', onSgdBalance: (c) => got.push(c) });
    assert.deepEqual(got, []);
    assert.equal(rows.length, 2);
  } finally { restore(); }
});

test('a Wise source that fails after the SGD statement gives no figure', async () => {
  const restore = stubFetch(balanceApi({ endOfStatementBalance: { value: 1, currency: 'SGD' } }, [], { failUsd: true }));
  try {
    const got = [];
    await assert.rejects(() => fetchWise({ token: 't', since: '2026-07-20', onSgdBalance: (c) => got.push(c) }), /500/);
    assert.deepEqual(got, []);
  } finally { restore(); }
});

test('no callback, no change: fetchWise still returns its rows', async () => {
  const restore = stubFetch(balanceApi({ ...STATEMENT, endOfStatementBalance: { value: 1, currency: 'SGD' } }));
  try {
    assert.equal((await fetchWise({ token: 't', since: '2026-07-20' })).length, 2);
  } finally { restore(); }
});
