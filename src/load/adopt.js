// Adopting a hand entry instead of importing a second copy of it.
//
// A transaction typed in by hand before the bank alert arrives is the same money as the alert's
// row, but it carries no imported_id, so the dedupe cannot see it and the loader wrote the row
// beside it: one refund, booked twice. This finds the hand entry each incoming row stands for, so
// the loader can stamp the row's imported_id onto it rather than write anything new.
//
// Conservative by construction, because the cost of a wrong match is a real transaction the human
// typed being re-dated and re-labelled as something it is not, while the cost of a missed match is
// the duplicate we already had. So a pair is kept only when each side has EXACTLY one candidate:
// two bank rows that could be one hand entry, or one bank row that could be two, are both left
// alone and reported as ambiguous. Nothing here deletes or writes; the caller does the update.

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (ymd) => Date.parse(`${ymd}T00:00:00Z`) / DAY_MS;

// A balance correction: payee `Balance adjustment`, or notes starting `Wise balance correction`.
// tend no longer writes one (its Wise check alerts only), but a budget can hold one, typed by hand
// to square the account or left by a pre-release build of tend. It carries no imported_id, so it
// reads as a hand entry, and it is never the human's record of a movement: stamping a bank row onto
// it would book the movement as the correction. Known by its notes or by its payee, by id (the
// caller resolves the budget's payees of that name) or, where a row carries it, by name.
export const ADJUST_PAYEE = 'Balance adjustment';
export const ADJUST_NOTE = 'Wise balance correction';

function isCorrection(t, correctionPayees) {
  return String(t.notes ?? '').startsWith(ADJUST_NOTE)
    || (t.payee != null && correctionPayees.has(t.payee))
    || String(t.payee_name ?? '').trim().toLowerCase() === ADJUST_PAYEE.toLowerCase();
}

// A hand entry, and one the human has not already settled. Every exclusion errs toward leaving
// the row alone:
//   imported_id          an importer wrote it, so it is not a hand entry (and the dedupe owns it)
//   transfer_id          already a transfer leg, which the transfer paths own
//   reconciled           the human has balanced that period
//   split (parent/child) re-dating a split moves categories the human typed
//   starting balance     an opening figure, not a movement
//   on or before floor   reconciled history is settled, whatever its flag says
//   balance correction   a correction row, not a movement (above)
function eligible(t, floor, correctionPayees) {
  return !t.imported_id
    && !isCorrection(t, correctionPayees)
    && !t.transfer_id
    && !t.reconciled
    && !t.is_parent && !t.subtransactions?.length
    && !t.is_child && !t.parent_id
    && !t.starting_balance_flag
    && (!floor || t.date > floor);
}

// correctionPayees: the ids of the budget's payees named like tend's adjustment payee.
export function findAdoptions(fresh, existing, { floor = null, windowDays, correctionPayees = new Set() }) {
  const hands = existing.filter((t) => eligible(t, floor, correctionPayees));
  // Same amount means same sign as well: amounts are signed integer cents, so a refund cannot
  // match the purchase it refunds.
  const candidates = new Map(fresh.map((txn) => [txn, hands.filter((h) => (
    h.amount === txn.amount
    && Math.abs(dayNumber(h.date) - dayNumber(txn.date)) <= windowDays))]));
  const claims = new Map();
  for (const hs of candidates.values()) {
    for (const h of hs) claims.set(h, (claims.get(h) ?? 0) + 1);
  }

  const adopt = [];
  const ambiguous = [];
  for (const [txn, hs] of candidates) {
    if (!hs.length) continue;
    if (hs.length === 1 && claims.get(hs[0]) === 1) adopt.push({ txn, hand: hs[0] });
    else ambiguous.push(txn);
  }
  return { adopt, ambiguous };
}
