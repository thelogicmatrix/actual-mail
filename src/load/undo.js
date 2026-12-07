// What `actual-mail-undo` may delete. The input is a MANIFEST of what one loader run wrote,
// `<YYYY-MM-DD> <imported_id>` per line, which run.sh saves under runs/written/. It is never a
// runs/*.jsonl archive: a sweep archives every row it extracted, including rows earlier runs
// imported and this one skipped as already present, so undoing an archive deleted those too.
export function parseManifest(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((line, i) => {
    const m = /^(\d{4}-\d{2}-\d{2}) (\S+)$/.exec(line);
    if (!m) {
      throw new Error(`line ${i + 1} is not "<date> <imported_id>". Pass a runs/written/*.ids `
        + 'manifest, not a runs/*.jsonl archive: an archive also holds rows earlier runs imported.');
    }
    return { date: m[1], id: m[2] };
  });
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
