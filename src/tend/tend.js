// The passes actual-mail-tend runs over what is already in Actual. Each pass takes the
// transactions read for this run and an api-like object, does its writes through that object
// only, and returns what it did. The rules live beside it (refunds.js, claims.js); this is the I/O.
//
// A dry run goes through the same pass with the same inputs, and only the write call is skipped.
// The report line is printed either way, in the tense that run used.

import { fileRefunds } from './refunds.js';
import { claimStates, planPayout, findPayouts } from './claims.js';

export const WINDOW_DAYS = 60;
export const CLAIM_CAP = 20;

// `; ` between what the human wrote and what tend adds, so neither is lost or run together. The
// existing notes are kept exactly as they are.
export function appendNote(notes, text) {
  return notes ? `${notes}; ${text}` : text;
}

// ctx: { dryRun, floor, today, claimPayer, local } where local(line) prints to stdout. Values
// (amounts, ids, categories) are budget data, so they go there and never to stderr.
export async function refundPass(txns, api, ctx) {
  const { dryRun, floor, today, claimPayer, local } = ctx;
  const matches = fileRefunds(txns, { floor, today, claimPayer, windowDays: WINDOW_DAYS });
  for (const { refund, purchase } of matches) {
    local(`${dryRun ? 'WOULD FILE' : 'REFUND'} ${refund.date} ${refund.amount} ${refund.account} `
      + `${refund.id} under ${purchase.id} category ${purchase.category}`);
    if (!dryRun) {
      await api.updateTransaction(refund.id,
        { category: purchase.category, notes: appendNote(refund.notes, 'Refund offset') });
    }
  }
  return { refunds: matches.length, changed: dryRun ? 0 : matches.length };
}

const settled = (t, floor) => Boolean(t?.reconciled) || Boolean(floor && t?.date && t.date <= floor);

// ctx: as refundPass, plus claimsCategory (the id ACTUAL_MAIL_CLAIMS_CATEGORY resolved to, or null)
// and notice(line), which prints to stderr. A notice names only the reason, never an amount or a
// payee, because stderr becomes an alert body.
//
// Runs before refundPass. Payouts go oldest first, and a claim one payout repays is not offered to
// a later one in the same run, dry or real, since its `paid` marker is not in the rows read.
//
// Per payout, the split is written FIRST and the claims are marked paid after. Each write is its
// own call, so a run can stop between them, and both ways recover on the next run:
//   - the split fails: nothing was written, the payout is still a payout, the claims still open,
//     and the next run splits it as this one tried to;
//   - a mark fails: the split's `Refund offset CLM<n>` line is the record that the claim was
//     repaid, so the next run does not offer that claim again and writes the missing marker
//     (`CLAIM MARKED`, counted in `marked`). A payout the human split by hand, its lines naming
//     CLM<n> in their own words, is read the same way (claims.js, repaidOn).
//
// Returns { claims: payouts split, notices, changed: writes made, marked: markers repaired }.
export async function claimPass(txns, api, ctx) {
  const { dryRun, floor, claimPayer, claimsCategory, local, notice } = ctx;
  const result = { claims: 0, notices: 0, changed: 0, marked: 0 };
  if (!claimPayer) return result;
  const leave = (reason) => {
    notice(`notice: claim payout left for you (${reason})`);
    result.notices += 1;
  };
  const markPaid = (c, date) => api.updateTransaction(c.txn.id,
    { notes: appendNote(c.txn.notes, `paid ${date}`) });

  const states = claimStates(txns, { claimPayer });
  // Settled history keeps its notes as they are; such a claim is already off the open list.
  for (const c of states.unmarked) {
    if (settled(c.txn, floor) || settled(c.parent, floor) || !c.paidOn) continue;
    local(`${dryRun ? 'WOULD MARK' : 'CLAIM MARKED'} ${c.txn.id} paid ${c.paidOn}`);
    if (!dryRun) {
      await markPaid(c, c.paidOn);
      result.changed += 1;
    }
    result.marked += 1;
  }

  let { open } = states;
  const payouts = findPayouts(txns, { floor, claimPayer })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const payout of payouts) {
    const offered = open.filter((c) => c.txn.date <= payout.date);
    // No open claim it could repay: the claim payer also pays the monthly salary, and this is it.
    // Silent, since a notice would alert every day until the human categorises the pay.
    if (!offered.length) continue;
    // A claimed figure we cannot read: no sum over these claims can be trusted.
    if (offered.some((c) => c.invalid)) { leave('invalid claim'); continue; }
    const plan = planPayout(payout, offered, { cap: CLAIM_CAP });
    // Only an exact, unique fit is written. Every other kind, 'remainder' included, is left: the
    // claim payer also pays the salary (see claims.js).
    if (plan.kind !== 'split') { leave(plan.kind); continue; }
    const claims = [...new Set(plan.lines.map((l) => l.claim).filter(Boolean))];
    // Each claim's spend gets a `paid` note, and settled history is never changed, so a claim on
    // it leaves the whole payout.
    if (claims.some((c) => settled(c.txn, floor) || settled(c.parent, floor))) { leave('settled'); continue; }
    // A gap line, and a claim line whose spend has no category, go under the claims category.
    if (!claimsCategory && plan.lines.some((l) => l.category === null)) {
      leave('no claims category');
      continue;
    }
    const subtransactions = plan.lines.map((l) => ({ amount: l.amount,
      category: l.category ?? claimsCategory, notes: l.note }));
    const total = subtransactions.reduce((s, l) => s + l.amount, 0);
    if (total !== payout.amount) throw new Error(`claim split lines sum to ${total}, not ${payout.amount}`);

    local(`${dryRun ? 'WOULD SPLIT' : 'CLAIM SPLIT'} ${payout.date} ${payout.amount} ${payout.account} `
      + `${payout.id} ${plan.kind}: ${subtransactions.map((l) => `${l.amount} category ${l.category} `
      + `"${l.notes}"`).join(', ')}; paid ${claims.map((c) => c.txn.id).join(' ')}`);
    if (!dryRun) {
      await api.updateTransaction(payout.id, { subtransactions });
      for (const c of claims) await markPaid(c, payout.date);
      result.changed += 1;
    }
    result.claims += 1;
    open = open.filter((c) => !claims.includes(c));
  }
  return result;
}

// The last stderr line, which run.sh records. Counts only. `wise` is the balance pass's outcome
// (wise-balance.js): ok, off or unknown, and skipped when --balance is not given.
export function countLine({ refunds = 0, claims = 0, notices = 0, wise = 'skipped' }) {
  return `tend: ${refunds} refund(s), ${claims} claim(s) split, ${notices} notice(s), wise ${wise}`;
}
