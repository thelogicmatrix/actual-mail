// The sweep's Wise balance check: Actual's balance of the account mapped to `wise-sgd` against
// Wise's own SGD figure. Alert only. Any gap, however small, is left for the human with a notice,
// and the entries most likely to explain it (hand entries, which have no imported_id) are listed on
// stdout. Nothing is written.
//
// An automatic correction for gaps up to S$1.00 was built and withdrawn before release: a budget
// rule can turn the inserted adjustment into a split, which a read-back by id does not see, so a
// wrong adjustment could stand while the run reported it corrected. docs/BACKLOG.md holds what a
// safe version needs.

import { WINDOW_DAYS } from './tend.js';

// diff = wise - actual.
export function decideBalance(actualCents, wiseCents) {
  if (wiseCents === null || wiseCents === undefined) return { kind: 'unknown', diffCents: 0 };
  const diffCents = wiseCents - actualCents;
  return { kind: diffCents === 0 ? 'ok' : 'off', diffCents };
}

export function formatCents(cents) {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

const dayOffset = (ymd, days) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 864e5)
  .toISOString().slice(0, 10);

// ctx: { today (the Singapore day), accountId (the `wise-sgd` account, or null when unmapped),
// wiseCents (Wise's SGD balance in cents at the extract this run loaded, or null when the extract
// gave none), local, notice }.
//
// api: getAccountBalance. Nothing else: this pass only reads.
//
// Returns { state: 'ok'|'off'|'unknown', notices }.
//
// The Wise figure is the one the sweep's extract read with the rows it imported, never a fetch of
// tend's own: a debit settling between the extract and a later fetch would read as a gap. No figure
// (the Wise source failed, or the run had none to pass) is 'unknown' with a notice, never a failed
// run. Values (balances, the gap, ids) go to stdout only. A notice carries none, because it lands
// in an alert channel.
export async function balancePass(txns, api, ctx) {
  const { today, accountId, wiseCents, local, notice } = ctx;
  const result = { state: 'unknown', notices: 0 };
  const say = (line) => { notice(line); result.notices += 1; };

  if (!accountId) {
    say('notice: Wise balance not checked (no wise-sgd account in the mapping)');
    return result;
  }

  if (!Number.isInteger(wiseCents)) {
    say('notice: Wise balance could not be checked');
    return result;
  }
  // Through the Singapore today, given as a YYYY-MM-DD string. Left to its default, Actual cuts
  // off at the process's local day, which on a UTC host at the 06:30 sweep is the Singapore
  // yesterday, so the rows dated today were missing from the figure compared with Wise's.
  const actual = await api.getAccountBalance(accountId, today);
  const { kind, diffCents } = decideBalance(actual, wiseCents);
  if (kind === 'ok') {
    result.state = 'ok';
    return result;
  }

  result.state = 'off';
  local(`WISE OFF ${diffCents} Actual ${formatCents(actual)} vs Wise ${formatCents(wiseCents)}`);
  say('notice: Wise balance differs from Actual, the likely rows are listed on the host');
  // A hand entry is the likely cause of a gap: every import carries an imported_id.
  const since = dayOffset(today, -WINDOW_DAYS);
  for (const t of txns) {
    if (t.account !== accountId || t.imported_id || t.is_child) continue;
    if (t.date < since || t.date > today) continue;
    local(`UNIMPORTED ${t.date} ${t.amount} ${t.id} ${t.payee_name ?? ''}`.trimEnd());
  }
  return result;
}
