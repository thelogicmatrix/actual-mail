// What `actual-mail-undo` may delete. The input is a MANIFEST of what one loader run wrote,
// `<YYYY-MM-DD> <imported_id>` per line, which run.sh saves under runs/written/. It is never a
// runs/*.jsonl archive: a sweep archives every row it extracted, including rows earlier runs
// imported and this one skipped as already present, so undoing an archive deleted those too.
// Since #10 a line can go on with the Actual id the loader read back after the write, and for a
// transfer the id of the mirror leg Actual created with it: `<date> <imported_id> <txn> [<mirror>]`.
// A line without them (every manifest before #10, or a write the read-back could not pin down) is
// list-only: --apply never deletes by imported_id.
export function parseManifest(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((line, i) => {
    const m = /^(\d{4}-\d{2}-\d{2}) (\S+)(?: (\S+))?(?: (\S+))?$/.exec(line);
    if (!m) {
      throw new Error(`line ${i + 1} is not "<date> <imported_id>". Pass a runs/written/*.ids `
        + 'manifest, not a runs/*.jsonl archive: an archive also holds rows earlier runs imported.');
    }
    return { date: m[1], id: m[2], ...(m[3] && { txnId: m[3] }), ...(m[4] && { mirrorId: m[4] }) };
  });
}

const shiftDay = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Wraps one addTransactions call and returns, for each row it wrote, the Actual id it got (#10).
// addTransactions does not return ids, so the accounts it can touch are read before and after:
// the written account, and for a transfer the target account where Actual makes the mirror leg.
// Nothing else writes to the local budget between the two reads, so a row in the second read and
// not in the first was made by this call. That difference is the proof an imported_id cannot give.
// A row is recorded only when exactly one new row in its account carries its imported_id, and a
// mirror only when it is new and the two legs name each other. Anything less leaves the line
// list-only, which costs a manual delete and never a wrong one.
export async function recordWrite(api, accountId, txns, opts, { accountForPayee = () => null } = {}) {
  const days = txns.map((t) => t.date).sort();
  const range = days.length ? [shiftDay(days[0], -1), shiftDay(days.at(-1), 1)] : null;
  const accounts = new Set([accountId]);
  for (const t of txns) { const a = t.payee && accountForPayee(t.payee); if (a) accounts.add(a); }
  const read = async () => {
    const all = new Map();
    if (range) for (const a of accounts) all.set(a, await api.getTransactions(a, range[0], range[1]));
    return all;
  };
  const before = await read();
  const known = new Set([...before.values()].flat().map((t) => t.id));
  const result = await api.addTransactions(accountId, txns, opts);
  const after = await read();
  const fresh = new Map([...after.values()].flat().filter((t) => !known.has(t.id)).map((t) => [t.id, t]));
  const mine = [...fresh.values()].filter((t) => (after.get(accountId) ?? []).includes(t));
  const lines = txns.filter((t) => t.imported_id).map((t) => {
    const line = { date: t.date, id: String(t.imported_id) };
    const hits = mine.filter((r) => String(r.imported_id) === line.id);
    if (hits.length !== 1) return line;
    line.txnId = hits[0].id;
    const mirror = hits[0].transfer_id && fresh.get(hits[0].transfer_id);
    if (mirror && mirror.transfer_id === hits[0].id) line.mirrorId = mirror.id;
    return line;
  });
  return { result, lines };
}

// What `actual-mail-undo --apply` deletes (#10). Only lines carrying an Actual id, and each one
// only while it is still the row this run wrote and nothing settled or foreign hangs off it:
//   - gone from the budget: nothing to do. A re-import after an earlier undo has a NEW Actual
//     id, so an old manifest can never reach it.
//   - imported_id differs from the line: something rewrote it since, so it is not ours as written.
//   - reconciled, or on or before the floor: settled history.
//   - a transfer: deleting one leg deletes both, so the other leg must be the mirror this run
//     recorded, still linked back, and unsettled. A leg Actual linked to an older row, or a link
//     made by hand later, is not ours to delete.
//   - a split: its transfer links sit on its parts, so any part that is a transfer keeps it.
// One leg of each transfer is deleted; Actual removes the other with it.
export function planApply(entries, transactions, { floor = null } = {}) {
  const byId = new Map();
  for (const t of transactions) {
    byId.set(t.id, t);
    for (const s of t.subtransactions ?? []) byId.set(s.id, s);
  }
  const settled = (t) => (t.reconciled ? 'reconciled'
    : floor && t.date <= floor ? `on or before the reconciliation floor ${floor}` : null);
  const remove = [];
  const kept = [];
  let unrecorded = 0;
  let gone = 0;
  for (const e of entries) {
    if (!e.txnId) { unrecorded += 1; continue; }
    const t = byId.get(e.txnId);
    if (!t) { gone += 1; continue; }
    const keep = (why) => kept.push({ t, why });
    if (String(t.imported_id ?? '') !== e.id) { keep('its imported id changed after the run'); continue; }
    const own = settled(t);
    if (own) { keep(own); continue; }
    if ((t.subtransactions ?? []).some((s) => s.transfer_id)) {
      keep('split with a transfer part, check it by hand'); continue;
    }
    if (e.mirrorId && !t.transfer_id) { keep('recorded as a transfer, no longer a transfer'); continue; }
    if (t.transfer_id) {
      const other = byId.get(t.transfer_id);
      if (t.transfer_id !== e.mirrorId || !other || other.transfer_id !== t.id) {
        keep('transfer, its other leg is not the one this run created'); continue;
      }
      const theirs = settled(other);
      if (theirs) { keep(`transfer, its other leg is ${theirs}`); continue; }
    }
    remove.push(t);
  }
  return { remove, kept, unrecorded, gone };
}

// Every transaction whose imported_id is exactly one this run wrote. Exact, because a transfer's
// joined id `a+b` was written whole. `remove` is what looks safe to delete by hand; the command
// reports and never deletes (see bin/actual-mail-undo.js for why). Each match is checked:
//   - reconciled, or on or before the reconciliation floor: settled history, kept.
//   - a transfer: Actual deletes BOTH legs when one goes, so the other leg must have been read,
//     be unreconciled and be past the floor too. A leg that was not read is not guessed at.
export function matchUndo(entries, transactions, { floor = null } = {}) {
  const ids = new Set(entries.map((e) => e.id));
  const byId = new Map(transactions.map((t) => [t.id, t]));
  const settled = (t) => (t.reconciled ? 'reconciled'
    : floor && t.date <= floor ? `on or before the reconciliation floor ${floor}` : null);
  const remove = [];
  const kept = [];
  for (const t of transactions) {
    if (!t.imported_id || !ids.has(String(t.imported_id))) continue;
    const own = settled(t);
    if (own) { kept.push({ t, why: own }); continue; }
    if (t.is_parent || t.subtransactions?.length) {
      kept.push({ t, why: 'split, its parts may carry transfers, check them by hand' }); continue;
    }
    if (t.transfer_id) {
      const other = byId.get(t.transfer_id);
      if (!other) { kept.push({ t, why: 'transfer, its other leg could not be checked' }); continue; }
      const theirs = settled(other);
      if (theirs) { kept.push({ t, why: `transfer, its other leg is ${theirs}` }); continue; }
    }
    remove.push(t);
  }
  return { remove, kept };
}

// The date range to read, with a day's margin either side, because a transfer's other leg can
// land a day off.
export function undoWindow(entries) {
  const days = entries.map((e) => e.date).sort();
  const shift = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  return days.length ? [shift(days[0], -1), shift(days.at(-1), 1)] : null;
}
