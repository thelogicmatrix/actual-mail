// Splitting a claim payout into the claims it repays.
//
// A claim is a spend whose notes carry `CLM<number>`, optionally `claimed <amount>` when the
// claimed figure differs from what was spent. A payout from ACTUAL_MAIL_CLAIM_PAYER repays some
// set of those claims in one credit. Until it is split, the payout sits as income while each
// claimed spend still counts as spending. This finds which open claims the payout repays, so tend
// can split it into one line per claim, each filed under its spend's category.
//
// Pure: it reads transactions and returns a plan, and the caller (tend.js) does every write.
//
// Conservative by construction, as refunds.js is. A wrong split books money into the wrong
// envelopes and marks the wrong claims paid, which then mis-matches the next payout too, so every
// doubt leaves the payout for the human. Only 'split' carries lines to write:
//   - exactly one subset of the open claims must sum to the payout to the cent ('split');
//   - two subsets that fit leave it ('ambiguous'), since we cannot tell which claims were paid;
//   - no subset fits and the claims together exceed the payout: leave it ('none');
//   - no subset fits and the claims together fall short: leave it ('remainder', with the
//     shortfall in remainderCents so the caller can say so). The claim payer also pays the
//     salary, and a salary credit landing while claims are open is exactly this case. Splitting
//     it would file most of a salary under the claims category and mark paid claims it did not
//     repay. An allowance paid beside claims looks the same, so it is left for the human too;
//   - no open claims at all is 'none': a salary, or claim notes not typed yet. The caller treats
//     this one as ordinary pay and stays silent;
//   - more open claims than the cap: 'overcap', no search.
//
// How the split is written, proved by scripts/verify-split.js against a real local budget on
// @actual-app/api 26.12.0: `api.updateTransaction(payoutId, { subtransactions: [{ amount,
// category, notes }, ...] })` WORKS. It turns the existing transaction into a parent
// (is_parent, its category left null) with one child per line, each child is_child with
// parent_id set, and getTransactions returns the children nested under `subtransactions`. The
// fallback, `api.internal.send('transactions-batch-update', ...)`, FAILS: `api.internal` is null
// on this client ("Cannot read properties of null (reading 'send')"). Notes on a split parent
// or on one of its children update with a plain updateTransaction and leave the split intact.

// The payer test is the one refunds.js uses to keep these credits out of its pass, so the two
// passes cannot disagree about which credit is a payout.
import { isPayer, isSplit } from './refunds.js';

// Loose on purpose: a human types these. `CLM1234`, `clm 1234`, `Refund offset CLM1234`.
const CLM = /\bCLM\s*(\d+)/i;
// The whole token after `claimed`, so `1,250.00` is read as one amount and not as `1`. One
// trailing mark that ends a sentence or a clause is not part of it (`claimed 26.00; paid ...` is
// how tend's own appended note reads). Anything else that is not an amount makes the claim invalid.
const CLAIMED = /\bclaimed\s+(\S+)/i;
// The word on its own. Present with no amount after it, the human meant a figure we cannot read.
const CLAIMED_WORD = /\bclaimed\b/i;
const TOKEN_END = /[.,;:)]$/;
const AMOUNT = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;
// The marker tend appends once a payout repays the claim, and the one a human writes by hand.
const PAID = /\bpaid\b/i;
// The note tend gives a claim's line in a split payout: the record that the claim was repaid,
// whether or not the `paid` marker on the spend landed.
const REPAID = /\bRefund offset CLM\s*(\d+)/gi;
// Any CLM number in a note, for the lines of a payout the human split in their own words.
const CLM_ALL = /\bCLM\s*(\d+)/gi;

// Cents from a typed decimal, by string, so `18.50` is 1850 exactly.
function toCents(text) {
  const [whole, frac = ''] = text.replaceAll(',', '').split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

const fromCents = (cents) => {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

export function parseClaim(notes) {
  if (typeof notes !== 'string') return null;
  const m = CLM.exec(notes);
  if (!m) return null;
  const claimed = CLAIMED.exec(notes);
  if (!claimed) {
    // `claimed` with nothing after it: a figure was meant, so the claim cannot be summed safely.
    return CLAIMED_WORD.test(notes) ? { clm: m[1], claimedCents: null, invalid: true }
      : { clm: m[1], claimedCents: null };
  }
  const token = claimed[1].replace(TOKEN_END, '');
  if (!AMOUNT.test(token)) return { clm: m[1], claimedCents: null, invalid: true };
  return { clm: m[1], claimedCents: toCents(token) };
}

// A claim only on a spend: a negative amount, not a transfer. A line of an already split payout
// can carry a CLM note (the gap line is even negative when less was claimed than spent), so the
// children of a positive parent are never claims. Within a split purchase, a claim noted on a
// line is that line; the parent's own note counts only when no line carries one, so one claim is
// never read twice.
function claimFrom(t, parent = null) {
  if (!(t.amount < 0) || t.transfer_id) return null;
  if (parent && !(parent.amount < 0)) return null;
  const parsed = parseClaim(t.notes);
  if (!parsed || PAID.test(t.notes)) return null;
  const claim = { txn: t, clm: parsed.clm, cents: parsed.claimedCents ?? -t.amount };
  // Invalid: the human meant a claimed figure we cannot read, so no sum built on it is safe.
  if (parsed.invalid) claim.invalid = true;
  return parent ? { ...claim, parent } : claim;
}

function unpaidClaims(txns) {
  const claims = [];
  for (const t of txns) {
    if (t.is_child || t.parent_id) continue;
    const kids = t.subtransactions ?? [];
    const fromKids = kids.map((k) => claimFrom(k, t)).filter(Boolean);
    // A paid line still counts as the line carrying the note, so the parent is not read instead.
    const kidNoted = kids.some((k) => parseClaim(k.notes));
    if (kidNoted) claims.push(...fromKids);
    else {
      const own = claimFrom(t);
      if (own) claims.push(own);
    }
  }
  return claims;
}

// CLM numbers a split already repaid, each with the date of the credit that repaid it. Two records
// count, and only ever on a credit's side, so the claimed spend's own notes are never the proof:
//   - a `Refund offset CLM<n>` note on a credit: a line of a split payout tend wrote, or a credit a
//     human filed that way;
//   - any line of a split credit from the claim payer whose note names CLM<n>, in whatever words
//     (`CLM123 Boat`, `Travel allowance CLM123`): a payout the human split by hand. A split
//     purchase's lines are claims, not records, and its parent is negative, so it never counts.
// Each is dated by the line that carries it, or by its parent when the line has no date.
function repaidOn(txns, claimPayer) {
  const seen = new Map();
  const record = (n, date) => { if (!seen.has(n)) seen.set(n, date); };
  for (const t of txns) {
    for (const [row, parent] of [[t, null], ...(t.subtransactions ?? []).map((k) => [k, t])]) {
      if (!(row.amount > 0) || typeof row.notes !== 'string') continue;
      for (const m of row.notes.matchAll(REPAID)) record(m[1], row.date ?? parent?.date ?? null);
    }
    if (claimPayer && t.amount > 0 && t.subtransactions?.length && isPayer(t, claimPayer)) {
      for (const k of t.subtransactions) {
        if (typeof k.notes !== 'string') continue;
        for (const m of k.notes.matchAll(CLM_ALL)) record(m[1], k.date ?? t.date ?? null);
      }
    }
  }
  return seen;
}

// open: claims no payout has repaid. unmarked: claims a split repaid whose spend lacks the `paid`
// marker (a run that split the payout and then failed before marking, or a payout the human split
// by hand), with paidOn, the date of that split, for the marker the caller writes. claimPayer is
// what tells a hand-split payout from any other split credit; without it only tend's own
// `Refund offset CLM<n>` lines count.
export function claimStates(txns, { claimPayer = null } = {}) {
  const repaid = repaidOn(txns, claimPayer);
  const open = [];
  const unmarked = [];
  for (const c of unpaidClaims(txns)) {
    if (repaid.has(c.clm)) unmarked.push({ ...c, paidOn: repaid.get(c.clm) });
    else open.push(c);
  }
  return { open, unmarked };
}

export const openClaims = (txns, opts) => claimStates(txns, opts).open;

// The lines one claim becomes. The spend's amount goes back to the spend's category, or to the
// claims category (category null) when the spend has none; where the claimed figure differs, the
// difference goes to the claims category in a line naming the gap, as a human splits it by hand.
function claimLines(c) {
  const spent = -c.txn.amount;
  const lines = [{ amount: spent, category: c.txn.category ?? null, note: `Refund offset CLM${c.clm}`,
    claim: c }];
  if (c.cents !== spent) {
    lines.push({ amount: c.cents - spent, category: null,
      note: `CLM${c.clm} claimed ${fromCents(c.cents)} vs ${fromCents(spent)} spent`, claim: c });
  }
  return lines;
}

const nothing = (kind) => ({ kind, lines: [], remainderCents: 0 });

export function planPayout(payout, claims, { cap = 20 } = {}) {
  if (claims.length > cap) return nothing('overcap');
  if (!claims.length) return nothing('none');

  // Every subset by bitmask, each sum built from the one without its lowest bit. At the cap that
  // is 2^20 sums in an 8 MB array, well under a second. Integer cents, compared exactly.
  const n = claims.length;
  const sums = new Float64Array(1 << n);
  let found = -1;
  let fits = 0;
  for (let mask = 1; mask < (1 << n); mask += 1) {
    const low = mask & -mask;
    sums[mask] = sums[mask ^ low] + claims[31 - Math.clz32(low)].cents;
    if (sums[mask] === payout.amount) {
      fits += 1;
      found = mask;
      if (fits > 1) return nothing('ambiguous');
    }
  }

  if (fits === 1) {
    const chosen = claims.filter((_, i) => found & (1 << i));
    return { kind: 'split', lines: chosen.flatMap(claimLines), remainderCents: 0 };
  }
  const total = sums[(1 << n) - 1];
  // Classified, never written: see 'remainder' above.
  if (total < payout.amount) {
    return { kind: 'remainder', lines: [], remainderCents: payout.amount - total };
  }
  return nothing('none');
}

// Positive, uncategorised, unsplit, unreconciled, after the floor, not a transfer, from the payer.
export function findPayouts(txns, { floor = null, claimPayer = null }) {
  if (!claimPayer) return [];
  return txns.filter((t) => t.amount > 0
    && !t.category
    && !t.transfer_id
    && !t.reconciled
    && !isSplit(t)
    && (!floor || t.date > floor)
    && isPayer(t, claimPayer));
}
