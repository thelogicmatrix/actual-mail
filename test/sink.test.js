import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendRows, rowsToSend, feedRow, flushSink, PENDING_PREFIX } from '../src/sink.js';
import { wiseRows } from '../src/sources/wise.js';
import { parseTrust } from '../src/parsers/trust-sg.js';
import { parseUob } from '../src/parsers/uob-sg.js';

const URL_ = 'https://example.test/api/feed/sample';
const OPTS = { url: URL_, token: 'tok-sample', accessId: 'id-sample', accessSecret: 'secret-sample' };

const CARD = {
  id: 'row-card', source: 'trust', account: 'card', date: '2026-07-28T07:24:00+08:00',
  amount: '-86.40', currency: 'AUD', payee: 'TEST MERCHANT AU', type: 'card', raw_ref: '<a@b>',
};
const REFUND = {
  id: 'row-refund', source: 'trust', account: 'card', date: '2026-07-29T09:00:00+08:00',
  amount: '12.00', currency: 'SGD', payee: 'TEST SHOP SG', type: 'refund', raw_ref: '<c@d>',
};
const INBOUND = {
  id: 'row-in', source: 'trust', account: 'main', date: '2026-07-29T10:00:00+08:00',
  amount: '50.00', currency: 'SGD', payee: 'TEST PERSON', type: 'transfer_in', raw_ref: '<e@f>',
};

// A fetch that records what it was asked and answers with `status`.
function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status,
      json: async () => ({ added: 2, merged: 0, offered: 0, ignored: 0 }) };
  };
  fn.calls = calls;
  return fn;
}

function capture() {
  const lines = [];
  const log = (l) => lines.push(l);
  log.lines = lines;
  return log;
}

test('no SINK_URL sends nothing', async () => {
  const fetch = fakeFetch();
  const r = await sendRows([CARD, REFUND], { ...OPTS, url: undefined, fetch, log: capture() });
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(r, { sent: 0, failed: 0 });
});

test('two new rows go in one POST with the right body and headers', async () => {
  const fetch = fakeFetch(200);
  const log = capture();
  const r = await sendRows([CARD, REFUND], { ...OPTS, fetch, log });
  assert.deepEqual(r, { sent: 2, failed: 0 });
  assert.equal(fetch.calls.length, 1);
  const { url, init } = fetch.calls[0];
  assert.equal(url, URL_);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.headers.Authorization, 'Bearer tok-sample');
  assert.equal(init.headers['CF-Access-Client-Id'], 'id-sample');
  assert.equal(init.headers['CF-Access-Client-Secret'], 'secret-sample');
  assert.deepEqual(JSON.parse(init.body), { rows: [
    { rowId: 'row-card', source: 'trust', account: 'card', date: '2026-07-28T07:24:00+08:00',
      amount: 8640, currency: 'AUD', payee: 'TEST MERCHANT AU', kind: 'debit' },
    { rowId: 'row-refund', source: 'trust', account: 'card', date: '2026-07-29T09:00:00+08:00',
      amount: 1200, currency: 'SGD', payee: 'TEST SHOP SG', kind: 'credit' },
  ] });
  assert.deepEqual(log.lines, ['sink sent 2 row(s)']);
});

test('a 500 logs its status and returns failed, naming no token, payee or amount', async () => {
  const log = capture();
  const r = await sendRows([CARD, REFUND], { ...OPTS, fetch: fakeFetch(500), log });
  assert.deepEqual(r, { sent: 0, failed: 2 });
  assert.deepEqual(log.lines, ['sink failed 500']);
});

test('a network error logs "sink failed network" and never throws', async () => {
  const log = capture();
  const fetch = async () => { throw new TypeError('fetch failed'); };
  const r = await sendRows([CARD], { ...OPTS, fetch, log });
  assert.deepEqual(r, { sent: 0, failed: 1 });
  assert.deepEqual(log.lines, ['sink failed network']);
});

test('nothing to send makes no request', async () => {
  const fetch = fakeFetch();
  const r = await sendRows([], { ...OPTS, fetch, log: capture() });
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(r, { sent: 0, failed: 0 });
});

test('an incoming transfer is transfer-in, a refund is credit, a spend is debit', () => {
  assert.equal(feedRow(CARD).kind, 'debit');
  assert.equal(feedRow(REFUND).kind, 'credit');
  assert.equal(feedRow(INBOUND).kind, 'transfer-in');
  assert.equal(feedRow(INBOUND).amount, 5000);
});

// --- which rows go ----------------------------------------------------------------------

const MAPPING = {
  '0000': 'acct-a',
  card: 'acct-b',
  main: 'acct-c',
  'pot:TEST POT': 'acct-d',
};
// Each `written` entry is what the loader handed addTransactions: an ordinary row keeps its own
// id as imported_id, a booked transfer carries a transfer payee and the joined ids.
const txn = (row, extra = {}) => ({ imported_id: row.id, amount: 0, ...extra });

test('only the rows this run wrote are sent', () => {
  const out = rowsToSend([CARD, REFUND, INBOUND], [txn(CARD), txn(INBOUND)], MAPPING);
  assert.deepEqual(out.map((r) => r.id), ['row-card', 'row-in']);
});

test('an own-account transfer is not sent, however it was written', () => {
  // A booked pair: the out leg is written with a transfer payee and both ids, the in leg is
  // suppressed and mirrored by Actual.
  const out = { ...CARD, id: 'pair-out', account: '0000', amount: '-20.00', currency: 'SGD',
    payee: 'TEST PERSON', type: 'transfer_out', date: '2026-07-30T08:00:00+08:00' };
  const into = { ...INBOUND, id: 'pair-in', amount: '20.00', date: '2026-07-30T08:00:30+08:00' };
  // A pot move, written with the pot's transfer payee.
  const pot = { ...CARD, id: 'pot', account: '0000', amount: '-5.00', currency: 'SGD',
    payee: 'TEST POT', type: 'pot_transfer' };
  // A payee naming one of your own mapped accounts, written as an ordinary row because no
  // licence let the loader invent the far leg.
  const named = { ...CARD, id: 'named', account: 'main', amount: '-7.00', currency: 'SGD',
    payee: 'A/C ending 0000', type: 'transfer_out' };
  // A pair the loader refused to link, so both legs went in as ordinary rows.
  const rOut = { ...out, id: 'refused-out', amount: '-30.00', date: '2026-07-31T08:00:00+08:00' };
  const rIn = { ...into, id: 'refused-in', amount: '30.00', date: '2026-07-31T08:00:10+08:00' };

  const rows = [CARD, out, into, pot, named, rOut, rIn];
  const written = [
    txn(CARD),
    txn(out, { imported_id: 'pair-out+pair-in', payee: 'xfer-c' }),
    txn(pot, { payee: 'xfer-d' }),
    txn(named), txn(rOut), txn(rIn),
  ];
  assert.deepEqual(rowsToSend(rows, written, MAPPING).map((r) => r.id), ['row-card']);
});

test('a row doubled on stdin is sent once', () => {
  assert.deepEqual(rowsToSend([CARD, CARD], [txn(CARD)], MAPPING).map((r) => r.id), ['row-card']);
});

// --- Wise refunds -----------------------------------------------------------------------

test('a positive Wise CARD- entry is a refund (credit), a positive Wise transfer is transfer-in', () => {
  const [refund, inbound] = wiseRows({ transactions: [
    { date: '2026-07-30T01:00:00Z', referenceNumber: 'CARD-0000',
      amount: { value: 22.31, currency: 'SGD' }, details: { description: 'TEST SHOP SG' } },
    { date: '2026-07-30T02:00:00Z', referenceNumber: 'TRANSFER-0000',
      amount: { value: 40, currency: 'SGD' }, details: { description: 'TEST PERSON' } },
  ] }, 'wise-sgd');
  assert.equal(refund.type, 'transfer_in', 'the source still types it by sign');
  assert.equal(feedRow(refund).kind, 'credit');
  assert.equal(feedRow(inbound).kind, 'transfer-in');
});

// --- redirects --------------------------------------------------------------------------

async function server(handler) {
  const requests = [];
  const s = createServer((req, res) => {
    requests.push({ method: req.method, headers: req.headers });
    req.resume();
    req.on('end', () => handler(req, res));
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${s.address().port}/api/feed/sample`, requests,
    close: () => new Promise((resolve) => s.close(resolve)) };
}

test('an Access login redirect is a failure, the second origin gets nothing, the batch stays pending', async () => {
  const login = await server((req, res) => { res.writeHead(200).end('<html>sign in</html>'); });
  const feed = await server((req, res) => {
    res.writeHead(302, { Location: login.url }).end();
  });
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  try {
    const log = capture();
    const r = await flushSink([CARD], { dir, ...OPTS, url: feed.url, log });
    assert.deepEqual(r, { sent: 0, failed: 1 });
    assert.deepEqual(log.lines, ['sink failed 302']);
    assert.equal(feed.requests.length, 1);
    assert.equal(login.requests.length, 0, 'the redirect must not be followed');
    assert.deepEqual(pendingIds(dir), ['row-card']);
  } finally { await feed.close(); await login.close(); }
});

// --- the pending file -------------------------------------------------------------------

const pendingFiles = (dir) => readdirSync(dir)
  .filter((n) => n.startsWith(PENDING_PREFIX) && n.endsWith('.json')).sort();
// Every queued id across the pending files, or null when there are none.
function pendingIds(dir) {
  const files = pendingFiles(dir);
  return files.length ? files.flatMap((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')).map((r) => r.id))
    : null;
}

test('a failed batch is kept, retried by a run with nothing new, and dropped on 2xx', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  const r1 = await flushSink([CARD, REFUND], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  assert.deepEqual(r1, { sent: 0, failed: 2 });
  assert.deepEqual(pendingIds(dir), ['row-card', 'row-refund']);

  const fetch = fakeFetch(200);
  const r2 = await flushSink([], { dir, ...OPTS, fetch, log: capture() });
  assert.deepEqual(r2, { sent: 2, failed: 0 });
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body).rows.map((x) => x.rowId),
    ['row-card', 'row-refund']);
  assert.equal(pendingIds(dir), null, 'delivered rows leave the pending file');
});

test('pending rows go first, with this run\'s rows, and a row in both is sent once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  const fetch = fakeFetch(200);
  await flushSink([CARD, INBOUND], { dir, ...OPTS, fetch, log: capture() });
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body).rows.map((x) => x.rowId), ['row-card', 'row-in']);
});

test('a second failure keeps the old and the new rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  await flushSink([REFUND], { dir, ...OPTS, fetch: async () => { throw new TypeError('fetch failed'); },
    log: capture() });
  assert.deepEqual(pendingIds(dir), ['row-card', 'row-refund']);
});

test('nothing pending and nothing new makes no request and no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  const fetch = fakeFetch(200);
  assert.deepEqual(await flushSink([], { dir, ...OPTS, fetch, log: capture() }), { sent: 0, failed: 0 });
  assert.equal(fetch.calls.length, 0);
  assert.equal(pendingIds(dir), null);
});

test('a failed send leaves exactly one pending file, written atomically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  await flushSink([REFUND], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  assert.equal(pendingFiles(dir).length, 1);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
});

// A partly written file and a read that fails outright: in both the queue is unknown, not empty.
const UNREADABLE = [
  ['half-written JSON', (file) => writeFileSync(file, '[{"id":"row-old","amount":"-1.')],
  ['a read error (EISDIR)', (file) => mkdirSync(file)],
  ['JSON that is not a list', (file) => writeFileSync(file, '{"id":"row-old"}')],
];
for (const [what, make] of UNREADABLE) {
  test(`an unreadable pending file (${what}) is left untouched, nothing is sent, and this run's rows are kept`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sink-'));
    const bad = join(dir, `${PENDING_PREFIX}0-0.json`);
    make(bad);
    const before = statSync(bad).isDirectory() ? 'dir' : readFileSync(bad, 'utf8');
    const fetch = fakeFetch(200);
    const log = capture();
    const r = await flushSink([CARD], { dir, ...OPTS, fetch, log });
    assert.deepEqual(r, { sent: 0, failed: 1 });
    assert.deepEqual(log.lines, ['sink pending unreadable']);
    assert.equal(fetch.calls.length, 0, 'the sink is skipped this run');
    assert.equal(statSync(bad).isDirectory() ? 'dir' : readFileSync(bad, 'utf8'), before, 'byte for byte');
    // This run's row is in a file of its own beside it, so it is not lost either.
    const others = pendingFiles(dir).filter((n) => join(dir, n) !== bad);
    assert.equal(others.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, others[0]), 'utf8')).map((x) => x.id), ['row-card']);
  });
}

test('once the unreadable file reads again, its rows and the held rows go together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  const bad = join(dir, `${PENDING_PREFIX}0-0.json`);
  writeFileSync(bad, JSON.stringify([REFUND]).slice(0, 10));
  await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(200), log: capture() });
  writeFileSync(bad, JSON.stringify([REFUND]));
  const fetch = fakeFetch(200);
  const r = await flushSink([], { dir, ...OPTS, fetch, log: capture() });
  assert.deepEqual(r, { sent: 2, failed: 0 });
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body).rows.map((x) => x.rowId).sort(),
    ['row-card', 'row-refund']);
  assert.equal(pendingIds(dir), null);
});

test('malformed pending entries are dropped by count, the rest are kept and sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  writeFileSync(join(dir, `${PENDING_PREFIX}0-0.json`), JSON.stringify(
    [null, CARD, { id: 'row-x', amount: 5 }, 'text', [], { ...REFUND, id: '' }]));
  const fetch = fakeFetch(500);
  const log = capture();
  const r = await flushSink([], { dir, ...OPTS, fetch, log });
  assert.deepEqual(r, { sent: 0, failed: 1 });
  assert.deepEqual(log.lines, ['sink pending dropped 5 malformed row(s)', 'sink failed 500']);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body).rows.map((x) => x.rowId), ['row-card']);
  assert.deepEqual(pendingIds(dir), ['row-card'], 'the good row stays queued, the malformed ones are gone');
});

test('a pending file holding only malformed entries is cleared without a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  writeFileSync(join(dir, `${PENDING_PREFIX}0-0.json`), '[null]');
  const fetch = fakeFetch(200);
  const log = capture();
  assert.deepEqual(await flushSink([], { dir, ...OPTS, fetch, log }), { sent: 0, failed: 0 });
  assert.deepEqual(log.lines, ['sink pending dropped 1 malformed row(s)']);
  assert.equal(fetch.calls.length, 0);
  assert.equal(pendingIds(dir), null);
});

test('a pending file that cannot be written is logged and the batch is still sent', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'sink-')), 'missing', 'deeper');
  const log = capture();
  const r = await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(200), log });
  assert.deepEqual(r, { sent: 1, failed: 0 });
  assert.deepEqual(log.lines, ['sink pending file unwritable', 'sink sent 1 row(s)']);
});

test('two failed sends in one millisecond from one process keep both batches', async (t) => {
  // A fixed clock: under a name of time and pid alone, the second write took the first file's
  // name, replaced it, and then removed it as an old file, so neither batch survived.
  t.mock.method(Date, 'now', () => 0);
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  await flushSink([REFUND], { dir, ...OPTS, fetch: fakeFetch(500), log: capture() });
  assert.deepEqual(pendingIds(dir), ['row-card', 'row-refund']);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
});

// --- a feed that failed to save ---------------------------------------------------------
// The feed answers 5xx when it could not store a batch. That is a failure like any non-2xx: the
// batch stays pending and goes again whole, under the same row ids.

test('a 503 keeps the batch, the next run delivers each row once, and nothing is sent after', async () => {
  const answers = [503, 200];
  const bodies = [];
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const status = answers.shift() ?? 200;
      bodies.push({ status, ids: JSON.parse(body).rows.map((x) => x.rowId) });
      res.writeHead(status, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${s.address().port}/api/feed/sample`;
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  try {
    const log1 = capture();
    assert.deepEqual(await flushSink([CARD, REFUND], { dir, ...OPTS, url, log: log1 }), { sent: 0, failed: 2 });
    assert.deepEqual(log1.lines, ['sink failed 503']);
    assert.deepEqual(pendingIds(dir), ['row-card', 'row-refund']);

    const log2 = capture();
    assert.deepEqual(await flushSink([], { dir, ...OPTS, url, log: log2 }), { sent: 2, failed: 0 });
    assert.deepEqual(log2.lines, ['sink sent 2 row(s)']);
    assert.equal(pendingIds(dir), null);

    // A third run with nothing new makes no request at all.
    assert.deepEqual(await flushSink([], { dir, ...OPTS, url, log: capture() }), { sent: 0, failed: 0 });
    assert.deepEqual(bodies, [
      { status: 503, ids: ['row-card', 'row-refund'] },
      { status: 200, ids: ['row-card', 'row-refund'] },
    ]);
    const delivered = bodies.filter((b) => b.status === 200).flatMap((b) => b.ids);
    assert.deepEqual(delivered, ['row-card', 'row-refund'], 'each row delivered exactly once');
  } finally { await new Promise((resolve) => s.close(resolve)); }
});

test('every non-2xx keeps the batch pending', async () => {
  for (const status of [400, 401, 403, 404, 429, 500, 502, 503, 504]) {
    const dir = mkdtempSync(join(tmpdir(), 'sink-'));
    const log = capture();
    const r = await flushSink([CARD], { dir, ...OPTS, fetch: fakeFetch(status), log });
    assert.deepEqual(r, { sent: 0, failed: 1 }, String(status));
    assert.deepEqual(log.lines, [`sink failed ${status}`]);
    assert.deepEqual(pendingIds(dir), ['row-card'], String(status));
  }
});

// --- card movements only ----------------------------------------------------------------
// The feed is for card spending: purchases, cancellations and refunds, plus money coming in
// that might be the partner paying back. A transfer out that is not a card spend (a PayNow, a
// bill payment, a Wise transfer to someone) is not spending on the trip and is left out. Each
// case goes through the real parser, so the test reads the metadata the parsers produce.

const trust = (text, ref) => parseTrust(text, ref);
const uob = (text, ref) => parseUob(text, ref);
const SPEND = [
  ['Trust card purchase', trust('You\u2019ve spent AUD 86.40 using Trust card at TEST MERCHANT AU on 28 Jul 2026 07:24SGT', '<a@b>'), 'debit'],
  ['Trust cancellation', trust('We\u2019ve cancelled your purchase of SGD 12.00 at TEST SHOP SG on 29 Jul 2026 09:00 SGT', '<c@d>'), 'credit'],
  ['Trust refund', trust('We\u2019ve refunded SGD 5.00 from TEST SHOP SG to your Trust card on 29 Jul 2026 10:00 SGT', '<e@f>'), 'credit'],
  ['Trust incoming PayNow', trust('You\u2019ve received a PayNow transfer of SGD 50.00 from TEST PERSON on 30 Jul 2026 10:00 SGT', '<g@h>'), 'transfer-in'],
];
const NOT_SPEND = [
  ['Trust PayNow out', trust('Your PayNow transfer of SGD 30.00 from A/C ending 0000 to TEST PERSON on 30 Jul 2026 08:00 SGT is successful', '<i@j>')],
  ['Trust local transfer out', trust('A local transfer of SGD 31.00 from A/C ending 0000 to TEST PERSON on 30 Jul 2026 08:10 SGT is successful', '<k@l>')],
  ['Trust bill payment', trust('Your transaction of SGD 99.00 from A/C ending 0000 to TEST INSURER on 30 Jul 2026 09:00 SGT is successful', '<m@n>')],
  ['UOB PayNow out', uob('You made a PayNow transfer of SGD 20.00 to TEST PERSON on your a/c ending 0000 at 9:40AM SGT, 24 Jul 26', '<o@p>')],
  ['UOB funds transfer', uob('You made/scheduled a funds transfer(s) of SGD 21.00 to TEST PERSON from your a/c ending 0000 at 9:50AM SGT, 24 Jul 26', '<q@r>')],
  ['UOB NETS payment', uob('You made a NETS QR payment of SGD 4.50 to TEST HAWKER SG on your a/c ending 0000 at 9:34AM SGT, 24 Jul 26', '<s@t>')],
  ['UOB ATM', uob('An ATM cash withdrawal of SGD 100.00 was made on your UOB account ending with 0000 at 12:26PM 26 Jul 26, SGT', '<u@v>')],
];
const [wiseCardDebit, wiseCardCredit, wiseTransferOut] = wiseRows({ transactions: [
  { date: '2026-07-30T01:00:00Z', referenceNumber: 'CARD-0000',
    amount: { value: -86.4, currency: 'AUD' }, details: { description: 'TEST MERCHANT AU' } },
  { date: '2026-07-31T01:00:00Z', referenceNumber: 'CARD-0000',
    amount: { value: 22.31, currency: 'AUD' }, details: { description: 'TEST MERCHANT AU' } },
  { date: '2026-07-30T02:00:00Z', referenceNumber: 'TRANSFER-0000',
    amount: { value: -30, currency: 'AUD' }, details: { description: 'TEST PERSON' } },
] }, 'wise-aud');
// Another balance, so its id differs from the transfer out's despite the shared reference.
const [wiseTransferIn] = wiseRows({ transactions: [
  { date: '2026-07-30T03:00:00Z', referenceNumber: 'TRANSFER-0000',
    amount: { value: 40, currency: 'SGD' }, details: { description: 'TEST PERSON' } },
] }, 'wise-sgd');
SPEND.push(['Wise card debit (typed transfer_out)', wiseCardDebit, 'debit'],
  ['Wise card refund', wiseCardCredit, 'credit'],
  ['Wise incoming transfer', wiseTransferIn, 'transfer-in']);
NOT_SPEND.push(['Wise transfer out', wiseTransferOut]);
const SPEND_MAPPING = { ...MAPPING, 'wise-aud': 'acct-e', 'wise-sgd': 'acct-f' };

for (const [what, row, kind] of SPEND) {
  test(`sent: ${what}, as ${kind}`, () => {
    assert.ok(row && row.id, 'the parser produced a row');
    const out = rowsToSend([row], [txn(row)], SPEND_MAPPING);
    assert.deepEqual(out.map((r) => r.id), [row.id]);
    assert.equal(feedRow(out[0]).kind, kind);
  });
}
for (const [what, row] of NOT_SPEND) {
  test(`left out: ${what}`, () => {
    assert.ok(row && row.id, 'the parser produced a row');
    assert.deepEqual(rowsToSend([row], [txn(row)], SPEND_MAPPING), []);
  });
}

test('in one mixed batch only the card movements and the incoming transfers go', () => {
  const rows = [...SPEND.map(([, r]) => r), ...NOT_SPEND.map(([, r]) => r)];
  const out = rowsToSend(rows, rows.map((r) => txn(r)), SPEND_MAPPING);
  assert.deepEqual(out.map((r) => r.id), SPEND.map(([, r]) => r.id));
});

// --- Up: the original amount as the row's own, plus what the bank charged for it ---------------

const UP = { id: 'u1', source: 'up', account: 'up-x', date: '2026-01-10T01:00:00.000Z', amount: '-40.00',
  currency: 'USD', payee: 'Test Cafe', type: 'card', raw_ref: 'r', charged: '-61.20', charged_currency: 'AUD' };

test('a foreign Up purchase sends the original amount and what Up charged', () => {
  const sent = feedRow(UP);
  assert.equal(sent.amount, 4000);
  assert.equal(sent.currency, 'USD');
  assert.deepEqual(sent.charged, { cents: 6120, currency: 'AUD' });
  assert.equal(sent.kind, 'debit');
});

test('a row with nothing converted sends no charged field, so other sources are unchanged', () => {
  assert.ok(!('charged' in feedRow({ ...UP, amount: '-61.20', currency: 'AUD' })));
  assert.ok(!('charged' in feedRow({ ...UP, charged: undefined, charged_currency: undefined })));
});

test('a move between Up accounts is never sent, even when it was imported as an ordinary row', () => {
  const row = { ...UP, type: 'own_transfer', amount: '20.00', currency: 'AUD', charged: '20.00' };
  assert.deepEqual(rowsToSend([row], [{ imported_id: 'u1' }], { 'up-x': 'A' }), []);
});

test('an Up purchase beside an equal credit from another bank is still sent', () => {
  const credit = { ...CARD, id: 'c1', account: 'card', date: UP.date, amount: '40.00', currency: 'USD', type: 'transfer_in' };
  const sent = rowsToSend([UP, credit], [{ imported_id: 'u1' }], { 'up-x': 'A', card: 'B' });
  assert.deepEqual(sent.map((r) => r.id), ['u1']);
});
