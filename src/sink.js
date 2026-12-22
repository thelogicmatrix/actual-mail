// An optional second destination: after a successful load, the card movements and incoming
// transfers that run wrote are posted to a JSON feed (SINK_URL). The budget is the system of
// record and this is a copy for another tool, so nothing here can fail the run. A batch the feed
// did not take (any non-2xx, a 5xx included), or rows a failed load had already written, are kept
// in a pending file and sent again on later runs, because the budget's dedupe means no later run
// writes those rows again. The rowId is stable across reruns, so the receiver drops a resend it already has.
import { readFileSync, writeFileSync, linkSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { toMinorUnits } from './row.js';
import { namedAccount, pairRows } from './load/transfers.js';

// Beside Actual's own cache, because that is the one directory a containerised run keeps. Files,
// plural: `sink-pending-<time>-<pid>-<uuid>.json`, one per write, so a write never replaces a file this
// code could not read. Steady state is one file, or none.
export const PENDING_PREFIX = 'sink-pending-';

// The run holds the flock while it waits, so a sink that accepts the connection and never answers
// must not stall the next hourly run.
const SINK_TIMEOUT_MS = 15000;

// The feed's shape. `amount` is positive minor units in the currency the bank reported, and
// `kind` carries the direction the sign used to. A Wise or Trust alert in a foreign currency keeps
// that currency: the SGD figure the loader writes to the budget is an FX estimate, not what the
// bank took, so it is not sent as `charged`.
//
// Wise types every positive entry `transfer_in` by sign alone, so a card refund arrives looking
// like money sent in. Its reference is what gives it away: Wise card movements carry a CARD-
// reference (see rawRefFor in src/sources/wise.js), and a positive one is a refund or reversal.
const isWiseCard = (row) => row.source === 'wise' && String(row.raw_ref ?? '').startsWith('CARD-');

export function feedRow(row) {
  const minor = toMinorUnits(row.amount);
  let kind = 'credit';
  if (minor < 0) kind = 'debit';
  else if (row.type === 'transfer_in' && !isWiseCard(row)) kind = 'transfer-in';
  // What the bank took for a converted purchase, when it said (Up does, an alert does not).
  const charged = row.charged && row.charged_currency !== row.currency
    ? { charged: { cents: Math.abs(toMinorUnits(row.charged)), currency: row.charged_currency } } : {};
  return { rowId: row.id, source: row.source, account: row.account, date: row.date,
    amount: Math.abs(minor), currency: row.currency, ...charged, payee: row.payee, kind };
}

// The feed counts card spending, so only card movements go: a purchase, a cancellation, a refund
// or reversal. Money coming in goes too, because the receiver checks it against the partner's
// payees and ignores the rest. Every other movement out (a PayNow, a local or funds transfer, a
// bill payment, a NETS QR payment, an ATM withdrawal, a Wise transfer to someone) is not a card
// spend, and sent as a debit it would count as trip spending. Wise types every entry by sign
// alone, so a Wise card debit arrives as `transfer_out`; its CARD- reference is what marks it.
const CARD_TYPES = new Set(['card', 'cancel', 'refund']);
export const isFeedMovement = (row) =>
  CARD_TYPES.has(row.type) || isWiseCard(row) || row.type === 'transfer_in';

// The rows behind the transactions this run handed to addTransactions, or stamped onto a hand
// entry by adoption (the same bank row, written as an update), that are card movements or money
// coming in (isFeedMovement above), minus every movement between your own accounts. Those are money changing pockets, not money spent or received, and
// the loader marks them four ways, so all four are checked:
//   - a booked transfer is written with a transfer payee (`payee`) in place of `payee_name`, and
//     its in leg is never written at all because Actual mirrors it
//   - a pot move is type `pot_transfer`
//   - a payee naming one of your mapped accounts ("a/c ending 0000") is a transfer even when no
//     licence let the loader book it as one
//   - a pair the loader refused to link (a leg already in the budget, or split by the floor) goes
//     in as two ordinary rows, so pairRows is asked again which rows are legs of one movement
export function rowsToSend(rows, written, mapping) {
  const ids = new Set(written.filter((t) => !t.payee).map((t) => String(t.imported_id)));
  const legs = new Set(pairRows(rows, mapping).pairs.flatMap(({ out, into }) => [out.id, into.id]));
  const sent = new Set();
  return rows.filter((r) => {
    if (!ids.has(r.id) || sent.has(r.id) || !isFeedMovement(r)) return false;
    if (r.type === 'pot_transfer' || legs.has(r.id) || namedAccount(r, mapping)) return false;
    sent.add(r.id);
    return true;
  });
}

// Never throws and never logs a value: stderr becomes the alert body under run.sh, so the failure
// line is the status alone, and the token, payees and amounts stay out of it.
export async function sendRows(rows, { url, token, accessId, accessSecret, fetch = globalThis.fetch,
  log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  if (!url || rows.length === 0) return { sent: 0, failed: 0 };
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (accessId) headers['CF-Access-Client-Id'] = accessId;
  if (accessSecret) headers['CF-Access-Client-Secret'] = accessSecret;
  let res;
  try {
    // redirect: 'manual', because Cloudflare Access answers a failed sign-in with a redirect to
    // its login page. Followed, the POST becomes a GET, the login page answers 200, the batch
    // counts as delivered, and the Access secret goes to the second origin. Unfollowed, the
    // 3xx is a failure like any other non-2xx.
    res = await fetch(url, { method: 'POST', headers, redirect: 'manual',
      body: JSON.stringify({ rows: rows.map(feedRow) }), signal: AbortSignal.timeout(SINK_TIMEOUT_MS) });
  } catch {
    log('sink failed network');
    return { sent: 0, failed: rows.length };
  }
  if (!res.ok) {
    log(`sink failed ${res.status}`);
    return { sent: 0, failed: rows.length };
  }
  log(`sink sent ${rows.length} row(s)`);
  return { sent: rows.length, failed: 0 };
}

// The stdin validator's amount shape (bin/actual-mail-load.js). A pending entry is read back from
// disk, so it is checked again rather than trusted: one null in the file used to throw on `r.id`
// and fail a run whose import had already succeeded, and every retry after it.
const AMOUNT = /^-?\d+\.\d{2}$/;
const isPendingRow = (r) => r !== null && typeof r === 'object' && !Array.isArray(r)
  && typeof r.id === 'string' && r.id !== '' && typeof r.amount === 'string' && AMOUNT.test(r.amount)
  && typeof r.currency === 'string' && typeof r.date === 'string';

// Every pending file, parsed. Only a missing directory or a file gone between the listing and the
// read means "nothing there"; any other failure marks the store unreadable, because an unreadable
// file is queued rows we cannot see yet, not an empty queue.
function readPending(dir) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(PENDING_PREFIX) && n.endsWith('.json'));
  } catch (e) {
    return e.code === 'ENOENT' ? { files: [], rows: [], malformed: 0 } : { unreadable: true };
  }
  const files = [];
  const rows = [];
  let malformed = 0;
  for (const name of names.sort()) {
    const file = join(dir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      return { unreadable: true };
    }
    if (!Array.isArray(parsed)) return { unreadable: true };
    files.push(file);
    for (const r of parsed) {
      if (isPendingRow(r)) rows.push(r);
      else malformed += 1;
    }
  }
  return { files, rows, malformed };
}

// Atomic: a reader never sees a half-written file, only the old state or the new one. A new name
// every time, so no write can ever land on top of a file holding someone else's rows. Time and pid
// alone were not unique: two writes in one millisecond from one process got one name, and the
// second replaced the first and then deleted it as an old file, losing both batches. The UUID makes
// a clash vanishingly rare, and `wx` plus a hard link (which fails on an existing target, where a
// rename would replace it) turns one that does happen into a failed write instead of a lost file.
function writePending(dir, rows) {
  const file = join(dir, `${PENDING_PREFIX}${Date.now()}-${process.pid}-${randomUUID()}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx' });
  try {
    linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return file;
}

// Sends this run's rows together with any a previous run could not deliver. The rows are written
// to disk BEFORE the request, so a run killed mid-send (the 600 s container timeout) still leaves
// them there, and a file is removed only once a 2xx has covered every row in it. A run that wrote
// nothing still retries, since the budget will never hand these rows back. The files hold payees
// and amounts, so they stay in the data directory on the host and their contents are never logged.
export async function flushSink(rows, { dir, ...opts }) {
  // No URL means the sink is off, and pending files from when it was on are left alone for it.
  if (!opts.url) return { sent: 0, failed: 0 };
  const log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));

  const pending = readPending(dir);
  if (pending.unreadable) {
    // The unreadable file is left exactly as it is and nothing is sent this run, so a file caught
    // mid-write or on a bad read is retried whole next time. This run's rows go to a file of
    // their own beside it, because the budget will not give them back either.
    log('sink pending unreadable');
    if (rows.length) {
      try { writePending(dir, rows); } catch { log('sink pending file unwritable'); }
    }
    return { sent: 0, failed: rows.length };
  }
  if (pending.malformed) log(`sink pending dropped ${pending.malformed} malformed row(s)`);

  const byId = new Map();
  for (const r of [...pending.rows, ...rows]) if (!byId.has(r.id)) byId.set(r.id, r);
  const batch = [...byId.values()];

  // Every pending entry was malformed: nothing left worth keeping.
  if (batch.length === 0) {
    removeAll(pending.files, log);
    return { sent: 0, failed: 0 };
  }
  // One file in, the old ones out, in that order: a crash between the two leaves the rows in both,
  // which the dedupe above absorbs. If the write fails the old files stay, and still hold theirs.
  let covered = pending.files;
  try {
    covered = [writePending(dir, batch)];
  } catch {
    log('sink pending file unwritable');
  }
  if (covered !== pending.files) removeAll(pending.files, log);

  const result = await sendRows(batch, opts);
  if (result.failed === 0) removeAll(covered, log);
  return result;
}

// The load failed after Actual had already accepted some rows: one account written before the
// next one threw, or every write done and the final sync refused. Those rows are queued without
// a request, because a retry's dedupe sees them as already present and never hands them back,
// and they are sent by the next run whose load succeeds, even one that writes nothing. Silent on
// success, so the failed run's log is the load failure alone. Never throws, so the caller can
// rethrow the load's own error.
export function holdSink(rows, { dir, url, log = (line) => process.stderr.write(`${line}\n`) }) {
  if (!url || rows.length === 0) return;
  try { writePending(dir, rows); } catch { log('sink pending file unwritable'); }
}

// A file left behind only means its rows are sent once more, which the feed ignores.
function removeAll(files, log) {
  try {
    for (const f of files) rmSync(f, { force: true });
  } catch { log('sink pending file not cleared'); }
}
