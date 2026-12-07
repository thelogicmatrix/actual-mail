// Filing a refund under the purchase it offsets.
//
// A refund arrives as a positive, uncategorised import, and until it is filed it sits as income
// in the budget while its purchase still counts as spending. This finds, for each such credit,
// the purchase it most plausibly reverses, so tend can give the credit that purchase's category.
// Pure: it reads transactions and returns pairs, and the caller does every write.
//
// Conservative by construction. A wrong match books money into the wrong envelope, and a missed
// one leaves a credit for the human to file as before, so every doubt skips:
//   - the purchase must be on the same account, from the same cleaned payee, dated on or before
//     the refund, within the window, and at least the refund's size (a refund is never bigger
//     than what it refunds);
//   - of those, the ones on the LATEST date are the candidates, and they must all carry one and
//     the same category. One uncategorised makes the refund wait: a later pass files it once the
//     human has categorised the purchase. Two categories means we cannot tell which purchase was
//     refunded, so it is left. Falling back to an older purchase would guess, so it does not.
//   - by date only. Actual stores no time of day, and sort_order is not chronological: a batch
//     from addTransactions gets DECREASING values, and the human can reorder a day by hand.
//   - a credit from the claim payer is never a refund. It repays claims, which another pass owns.
//     An earlier purchase from the same payee does not change that.

import { cleanPayee } from '../payee.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (ymd) => Date.parse(`${ymd}T00:00:00Z`) / DAY_MS;

// Every spelling a transaction carries for its payee, cleaned. The raw bank text and the payee
// Actual shows can differ (a payee rule renamed it, or the row predates the cleaner and its
// payee is the raw descriptor), so two transactions share a payee when any of these agree.
function payeeKeys(t) {
  const keys = new Set();
  for (const s of [t.imported_payee, t.payee_name]) {
    if (typeof s === 'string' && s.trim()) keys.add(cleanPayee(s.trim()));
  }
  return keys;
}

const shares = (a, b) => [...a].some((k) => b.has(k));
export const isSplit = (t) => t.is_parent || t.is_child || t.parent_id || t.subtransactions?.length;

// A credit tend may file. Each exclusion leaves the row to the human or to another pass:
//   no imported_id        a hand entry, which the human filed as they typed it
//   category              already filed
//   transfer_id           money between accounts, not a refund
//   reconciled, floor     settled history is never changed
//   split                 the categories are the human's
//   claim payer           a claim payout
function isCandidate(t, { floor, today, claimPayer, windowDays }) {
  return t.amount > 0
    && t.imported_id
    && !t.category
    && !t.transfer_id
    && !t.reconciled
    && !isSplit(t)
    && (!floor || t.date > floor)
    && dayNumber(today) - dayNumber(t.date) <= windowDays
    && !isPayer(t, claimPayer);
}

// Case-blind, and against the setting both as written and cleaned: a miss here files a claim
// payout as a refund, so this check errs toward matching.
export function isPayer(t, claimPayer) {
  if (!claimPayer) return false;
  const payer = new Set([claimPayer, cleanPayee(claimPayer)].map((s) => s.trim().toLowerCase()));
  return [...payeeKeys(t)].some((k) => payer.has(k.toLowerCase()));
}

export function fileRefunds(txns, { floor = null, today, claimPayer = null, windowDays = 60 }) {
  const opts = { floor, today, claimPayer, windowDays };
  const purchases = txns.filter((t) => t.amount < 0 && !t.transfer_id && !t.is_child && !t.parent_id);
  const matches = [];
  for (const refund of txns) {
    if (!isCandidate(refund, opts)) continue;
    const keys = payeeKeys(refund);
    const eligible = purchases.filter((p) => (
      p.account === refund.account
      && -p.amount >= refund.amount
      && p.date <= refund.date
      && dayNumber(refund.date) - dayNumber(p.date) <= windowDays
      && shares(payeeKeys(p), keys)));
    if (!eligible.length) continue;
    const latest = eligible.reduce((d, p) => (p.date > d ? p.date : d), eligible[0].date);
    const onLatest = eligible.filter((p) => p.date === latest);
    const categories = new Set(onLatest.map((p) => p.category ?? null));
    if (categories.size === 1 && onLatest[0].category) matches.push({ refund, purchase: onLatest[0] });
  }
  return matches;
}
