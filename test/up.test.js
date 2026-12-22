// The Up source. Every shape here is the documented one (developer.up.com.au and the OpenAPI file
// in github.com/up-banking/api), every value is invented, and no test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upRows, fetchUp, listUpAccounts } from '../src/sources/up.js';
import { main } from '../src/cli.js';

const PAGE = JSON.parse(readFileSync(new URL('./fixtures/up/transactions.json', import.meta.url)));
const SPENDING = '00000000-0000-0000-0000-00000000000a';
const SAVER = '00000000-0000-0000-0000-00000000000b';
const START = '2026-01-09';

const rows = (start = START) => upRows(PAGE.data, SPENDING, start);
const byPayee = (name, list = rows()) => list.find((r) => r.payee === name);

test('only settled transactions become rows', () => {
  assert.equal(rows().length, 4);
  assert.equal(byPayee('Test Hotel'), undefined, 'a HELD row can still change or vanish');
});

test('a domestic card purchase: AUD, dated when it was made, and when it settled', () => {
  const r = byPayee('Test Cafe');
  assert.equal(r.source, 'up');
  assert.equal(r.account, `up-${SPENDING}`);
  assert.equal(r.amount, '-4.50', 'the settled amount, not the held one, and without the round-up');
  assert.equal(r.currency, 'AUD');
  assert.equal(r.charged, '-4.50');
  assert.equal(r.charged_currency, 'AUD');
  assert.equal(r.type, 'card');
  assert.equal(r.date, '2026-01-10T09:15:00+11:00', 'as Up gave it: the offset says which day it was');
  assert.equal(r.settled, '2026-01-12T04:00:00+11:00');
});

test('a foreign purchase keeps the original amount and currency, and what Up charged', () => {
  // The value in Up's own example uses a decimal COMMA. Read as text it would be a hundredfold out.
  const r = byPayee('Test Warung');
  assert.equal(r.amount, '-1053698.77');
  assert.equal(r.currency, 'IDR');
  assert.equal(r.charged, '-107.92');
  assert.equal(r.charged_currency, 'AUD');
});

const withForeign = (foreignAmount, base = -1000) => {
  const t = structuredClone(PAGE.data[1]);
  t.attributes.amount.valueInBaseUnits = base;
  t.attributes.foreignAmount = foreignAmount;
  return upRows([t], SPENDING, START)[0];
};

test('a currency with no cents, and one with three decimals, keep their magnitude', () => {
  const yen = withForeign({ currencyCode: 'JPY', value: '-5000', valueInBaseUnits: -5000 });
  assert.equal(yen.amount, '-5000.00');
  const grouped = withForeign({ currencyCode: 'JPY', value: '-5,000', valueInBaseUnits: -5000 });
  assert.equal(grouped.amount, '-5000.00', 'three digits after a comma are thousands, not decimals');
  const dinar = withForeign({ currencyCode: 'KWD', value: '-1.250', valueInBaseUnits: -1250 });
  assert.equal(dinar.amount, '-1.25');
});

test('a foreign refund is positive on both figures', () => {
  const r = withForeign({ currencyCode: 'USD', value: '7.00', valueInBaseUnits: 700 }, 1000);
  assert.equal(r.amount, '7.00');
  assert.equal(r.charged, '10.00');
  assert.equal(r.type, 'refund');
});

test('a foreign figure that contradicts itself is dropped rather than guessed, and AUD stands', () => {
  const r = withForeign({ currencyCode: 'USD', value: '-7.00', valueInBaseUnits: -999 });
  assert.equal(r.amount, '-10.00');
  assert.equal(r.currency, 'AUD');
});

test('a move between Up accounts names the other one', () => {
  const r = byPayee('Transfer to Test Saver');
  assert.equal(r.type, 'own_transfer');
  assert.equal(r.transfer_account, `up-${SAVER}`);
});

test('a bank transfer carries its raw text for matching, and never the typed message', () => {
  const r = byPayee('Test Payer');
  assert.equal(r.type, 'transfer_in');
  assert.equal(r.bank_text, 'TEST PAYER REF');
  assert.ok(!JSON.stringify(r).includes('a note a person typed'));
});

test('the row id comes from Up\'s transaction id, so a rerun gives the same one', () => {
  const again = upRows([PAGE.data[0]], SPENDING, START);
  assert.equal(again[0].id, byPayee('Test Cafe').id);
  assert.equal(new Set(rows().map((r) => r.id)).size, 4);
});

test('the start date is the day Up shows and includes itself; earlier rows are skipped', () => {
  assert.ok(byPayee('Test Payer', rows('2026-01-09')));
  assert.equal(byPayee('Test Payer', rows('2026-01-10')), undefined);
});

test('a purchase made before the start date stays out even though it settles after it', () => {
  assert.equal(byPayee('Test Cafe', rows('2026-01-11')), undefined, 'it was logged by hand');
});

// --- the client ------------------------------------------------------------------------------

const account = (id, accountType) => ({ type: 'accounts', id, attributes: {
  displayName: `Test ${accountType}`, accountType, ownershipType: 'INDIVIDUAL',
  balance: { currencyCode: 'AUD', value: '1.00', valueInBaseUnits: 100 },
  createdAt: '2025-01-01T00:00:00+11:00' } });

async function withFetch(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const a = answer(String(url));
    return a instanceof Response ? a : new Response(JSON.stringify(a), { status: 200 });
  };
  try {
    return { result: await fn().catch((error) => ({ error })), calls };
  } finally {
    globalThis.fetch = real;
  }
}

const EMPTY = { data: [], links: { prev: null, next: null } };
const NEXT = `https://api.up.com.au/api/v1/accounts/${SPENDING}/transactions?page%5Bafter%5D=x`;

test('one listing per account, settled only, from the start date, following next to the end', async () => {
  const { result, calls } = await withFetch((url) => {
    if (url.includes('/transactions')) {
      if (url === NEXT) return { data: PAGE.data.slice(2), links: { prev: 'x', next: null } };
      if (url.includes(SPENDING)) return { data: PAGE.data.slice(0, 2), links: { prev: null, next: NEXT } };
      return EMPTY;
    }
    return { data: [account(SPENDING, 'TRANSACTIONAL'), account(SAVER, 'SAVER')], links: { prev: null, next: null } };
  }, () => fetchUp({ token: 'test-token', startDate: START }));

  assert.equal(result.length, 4, 'both pages');
  const listings = calls.filter((c) => c.url.includes('/transactions') && c.url !== NEXT);
  assert.equal(listings.length, 2, 'one per account, not one per window');
  const q = new URL(listings[0].url).searchParams;
  assert.equal(q.get('filter[status]'), 'SETTLED');
  assert.equal(q.get('filter[since]'), '2026-01-08T00:00:00Z', 'a day early, then filtered by the day Up shows');
  assert.equal(q.get('page[size]'), '100');
  assert.ok(calls.every((c) => c.init.headers.Authorization === 'Bearer test-token'));
});

test('the token never follows a next link to another host', async () => {
  const { result, calls } = await withFetch(
    () => ({ data: [], links: { next: 'https://example.com/api/v1/accounts?page=2' } }),
    () => fetchUp({ token: 'test-token', startDate: START }));
  assert.match(result.error.message, /next link/);
  assert.equal(calls.length, 1);
});

test('a next link that repeats stops the run instead of looping', async () => {
  const same = 'https://api.up.com.au/api/v1/accounts?page%5Bafter%5D=x';
  const { result, calls } = await withFetch(() => ({ data: [], links: { next: same } }),
    () => fetchUp({ token: 'test-token', startDate: START }));
  assert.match(result.error.message, /next link/);
  assert.ok(calls.length <= 3);
});

test('an HTTP error fails the source once, with no token and no account id in the message', async () => {
  const { result, calls } = await withFetch((url) => (url.includes('/transactions')
    ? new Response('{}', { status: 500 })
    : { data: [account(SAVER, 'SAVER')], links: { next: null } }),
  () => fetchUp({ token: 'test-token', startDate: START }));
  assert.match(result.error.message, /^Up 500 on SAVER transactions/);
  assert.ok(!/test-token|0000000b/.test(result.error.message), result.error.message);
  assert.equal(calls.length, 2, 'a status is not retried');
});

test('a 401 says to check the token', async () => {
  const { result } = await withFetch(() => new Response('{}', { status: 401 }),
    () => fetchUp({ token: 'test-token', startDate: START }));
  assert.match(result.error.message, /^Up 401 on accounts .*UP_API_TOKEN/);
});

test('a missing or malformed start date is refused before any request', async () => {
  for (const startDate of [undefined, '', '09/01/2026', '2026-13-01']) {
    const { result, calls } = await withFetch(() => EMPTY, () => fetchUp({ token: 't', startDate }));
    assert.match(result.error.message, /UP_START_DATE/, String(startDate));
    assert.equal(calls.length, 0);
  }
});

test('listUpAccounts gives the mapping key, type, ownership and name', async () => {
  const { result } = await withFetch(() => ({ data: [account(SAVER, 'SAVER')], links: { next: null } }),
    () => listUpAccounts('test-token'));
  assert.deepEqual(result, [{ key: `up-${SAVER}`, id: SAVER, type: 'SAVER',
    ownership: 'INDIVIDUAL', name: 'Test SAVER' }]);
});

// --- the command -------------------------------------------------------------------------------

async function cli(argv, env, fetchUpImpl) {
  const keep = {};
  for (const k of ['UP_API_TOKEN', 'UP_START_DATE', 'WISE_API_TOKEN']) {
    keep[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
  const outs = [];
  const errs = [];
  const { write: out } = process.stdout;
  const { write: err } = process.stderr;
  process.stdout.write = (s) => { outs.push(String(s)); return true; };
  process.stderr.write = (s) => { errs.push(String(s)); return true; };
  process.exitCode = 0;
  try {
    await main(argv, { fetchMessages: async function* () {}, fetchWise: async () => [], fetchUp: fetchUpImpl });
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    for (const [k, v] of Object.entries(keep)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { out: outs.join(''), err: errs.join(''), code };
}

test('with no token the Up source is off, silently', async () => {
  let called = false;
  const r = await cli(['--format', 'jsonl'], {}, async () => { called = true; return []; });
  assert.equal(called, false);
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
  assert.equal(r.err, '0 row(s), 0 ignored\n', 'not one word about Up');
});

test('an explicit --source up with no token fails and says so', async () => {
  const r = await cli(['--source', 'up'], {}, fetchUp);
  assert.equal(r.code, 1);
  assert.match(r.err, /^SOURCE FAILED up: UP_API_TOKEN is not set$/m);
});

test('with a token, --source all asks Up from the configured start date, not the run window', async () => {
  let asked = null;
  const r = await cli(['--format', 'jsonl', '--since', '2026-02-01'],
    { UP_API_TOKEN: 't', UP_START_DATE: START }, async (o) => { asked = o; return rows(); });
  assert.deepEqual(asked, { token: 't', startDate: START });
  assert.equal(r.out.trim().split('\n').length, 4);
});

test('a failed Up source is named, exits 1 and discards nothing else', async () => {
  const r = await cli([], { UP_API_TOKEN: 't', UP_START_DATE: START },
    async () => { throw new Error('Up 500 on accounts'); });
  assert.equal(r.code, 1);
  assert.match(r.err, /^SOURCE FAILED up: Up 500 on accounts$/m);
});

test('--up-accounts prints the mapping keys and exits', async () => {
  const keep = process.env.UP_API_TOKEN;
  process.env.UP_API_TOKEN = 'test-token';
  const outs = [];
  const { write } = process.stdout;
  process.stdout.write = (s) => { outs.push(String(s)); return true; };
  try {
    await withFetch(() => ({ data: [account(SAVER, 'SAVER')], links: { next: null } }),
      () => main(['--up-accounts']));
  } finally {
    process.stdout.write = write;
    if (keep === undefined) delete process.env.UP_API_TOKEN; else process.env.UP_API_TOKEN = keep;
  }
  assert.equal(outs.join(''), `up-${SAVER}  SAVER  INDIVIDUAL  Test SAVER\n`);
});

test('just after midnight in Up\'s offset belongs to the new day, for the start date too', () => {
  const t = structuredClone(PAGE.data[0]);
  t.attributes.createdAt = '2026-01-10T01:00:00+11:00'; // 22:00 on the 9th in Singapore
  assert.equal(upRows([t], SPENDING, '2026-01-10').length, 1);
  t.attributes.createdAt = '2026-01-09T23:59:00+11:00';
  assert.equal(upRows([t], SPENDING, '2026-01-10').length, 0);
});

// --- the token stays out of every message --------------------------------------------------------

test('a token is trimmed, and one with whitespace inside is refused without a request', async () => {
  const ok = await withFetch(() => EMPTY, () => fetchUp({ token: ' test-token\r\n', startDate: START }));
  assert.equal(ok.calls[0].init.headers.Authorization, 'Bearer test-token');
  for (const token of ['test\ntoken', 'test token', 'test\ttoken']) {
    const { result, calls } = await withFetch(() => EMPTY, () => fetchUp({ token, startDate: START }));
    assert.equal(result.error.message, 'UP_API_TOKEN is not usable: it has a space, a line break or a non-ASCII character inside it');
    assert.equal(calls.length, 0);
  }
});

test('a request error passes on a known code and never its own text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failWith = async (error) => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => { throw error; };
    try {
      const p = fetchUp({ token: 'test-token', startDate: START }).catch((e) => e);
      for (let i = 0; i < 40; i += 1) { await new Promise(setImmediate); t.mock.timers.tick(60_000); }
      return await p;
    } finally { globalThis.fetch = real; }
  };
  const secret = 'Headers.append: "Bearer test-token" is an invalid header value';
  const plain = await failWith(new TypeError(secret));
  assert.equal(plain.message, 'Up unreachable after 6 attempts on accounts');
  assert.equal(plain.cause, undefined, 'a cause is printed with an uncaught error');
  const coded = await failWith(Object.assign(new TypeError(secret), { cause: { code: 'EAI_AGAIN' } }));
  assert.equal(coded.message, 'Up unreachable after 6 attempts on accounts (EAI_AGAIN)');
  const odd = await failWith(Object.assign(new TypeError(secret), { code: 'test-token' }));
  assert.ok(!odd.message.includes('test-token'));
});

test('an answer that is not JSON is reported without quoting it', async () => {
  const { result } = await withFetch(() => new Response('<html>private</html>', { status: 200 }),
    () => fetchUp({ token: 'test-token', startDate: START }));
  assert.equal(result.error.message, 'Up sent an unreadable answer on accounts');
});
