import { toMinorUnits } from '../row.js';
import { WINDOW_MS } from './transfers.js';

// Up's own path through the loader. An Up row is a move between your own accounts only when Up says
// so (`transfer_account`) or an `up-transfer:` key matches it. Nothing here is guessed from amount
// and time, which is what transfers.js does for banks that only send alerts, and Up rows never
// enter that.

// The mapping key prefix that recognises a move to or from an account with no feed of its own:
// `up-transfer:<text>` maps a piece of Up's description or raw bank text to the Actual account on
// the other side. That side can never send a row, so the Up row alone books both legs.
export const UP_TRANSFER = 'up-transfer:';

const DAY_MS = 24 * 60 * 60 * 1000;

// The Actual account on the other side of an Up row, or null when the row is not a move between
// your own accounts. Text is matched on a bank transfer only: a shop can carry a bank's name. Text
// matching keys for two different accounts is refused.
export function ownMoveTarget(row, mapping) {
  // An unmapped source account is left for loadRows, which stops the run over it.
  if (row.source !== 'up' || !mapping[row.account]) return null;
  if (row.transfer_account) return mapping[row.transfer_account] ?? null;
  if (row.type !== 'transfer_in' && row.type !== 'transfer_out') return null;
  const text = `${row.payee}\n${row.bank_text ?? ''}`.toLowerCase();
  const targets = new Set(Object.keys(mapping)
    .filter((k) => k.startsWith(UP_TRANSFER)
      && text.includes(k.slice(UP_TRANSFER.length).trim().toLowerCase()))
    .map((k) => mapping[k]));
  return targets.size === 1 ? [...targets][0] : null;
}

// Joins the two halves of each move between Up accounts, as a Map holding each half's other half.
// Up has said both rows are moves between these two accounts, so equal moves inside the window are
// interchangeable and the closest are joined. A row left over is still a move, never spending: Up
// reports a round-up on the Saver only.
function joinHalves(rows) {
  const candidates = [];
  const intos = rows.filter((r) => toMinorUnits(r.amount) > 0);
  for (const out of rows.filter((r) => toMinorUnits(r.amount) < 0)) {
    for (const into of intos) {
      const gap = Math.abs(Date.parse(out.date) - Date.parse(into.date));
      if (out.transfer_account === into.account && into.transfer_account === out.account
        && toMinorUnits(out.amount) === -toMinorUnits(into.amount) && gap <= WINDOW_MS) {
        candidates.push({ out, into, gap });
      }
    }
  }
  candidates.sort((a, b) => a.gap - b.gap);
  const other = new Map();
  for (const { out, into } of candidates) {
    if (other.has(out.id) || other.has(into.id)) continue;
    other.set(out.id, into);
    other.set(into.id, out);
  }
  return other;
}

// An account's transactions by id, the parts of a split included.
const byId = (txnsIn, account) => new Map((txnsIn.get(account) ?? [])
  .flatMap((t) => [t, ...(t.subtransactions ?? [])]).map((t) => [t.id, t]));

// Transfers of `amount` from one account to the other that no importer wrote. `leg` is the side
// money left. Actual gives the mirrored side of a transfer this loader booked no imported_id, so
// both sides are checked. A leg inside a split counts, and is never edited.
function handTransfers({ from, to, amount }, txnsIn) {
  const arrivals = byId(txnsIn, to);
  return [...byId(txnsIn, from).values()].flatMap((t) => {
    const mirror = t.transfer_id && t.amount === -amount ? arrivals.get(t.transfer_id) : null;
    if (!mirror || t.imported_id || mirror.imported_id) return [];
    return [{ leg: t, locked: Boolean(t.reconciled || mirror.reconciled || t.is_child || t.parent_id) }];
  });
}

// Whether an entry carrying a move's id is that move: linked, between its two accounts, for its
// amount, in its direction. A link alone is not enough. A corrected `up-transfer:` key leaves the
// earlier move linked to the wrong account.
function isMove({ from, to, amount }, entry, txnsIn) {
  const [other, signed] = entry.accountId === from ? [to, -amount] : [from, amount];
  if (entry.accountId !== from && entry.accountId !== to) return false;
  const t = byId(txnsIn, entry.accountId).get(entry.txnId);
  return Boolean(t?.transfer_id) && t.amount === signed && byId(txnsIn, other).has(t.transfer_id);
}

// Decides what each move between your own accounts needs. Every row is matched against what the
// budget holds first, reconciled days included, and only then does the floor decide what may be
// written. Deciding the floor first hid one leg of a move across midnight and booked it again.
//
//   rows        the own-move rows, below the floor too
//   present     row id -> the budget's entries carrying it (loadRows builds this)
//   txnsIn      Actual account id -> its transactions over the period read
//   dayOf       a row's own day; bookDay the day it would be written under
//   open        whether a row is above the floor
//   startDate   UP_START_DATE, the first day not logged by hand
//
// An entry carrying the id that is not this move may have been edited by a person, and guessing at
// it would drop a leg or double one, so it is reported and left.
export function planOwnMoves(rows, mapping, { present, txnsIn, dayOf, bookDay, open, floor, startDate, windowDays }) {
  const plan = { writes: [], adopt: [], problems: [], oldHands: new Map(), present: 0, withinAccount: 0 };
  const entries = (r) => present.get(r.id) ?? [];
  const joinedId = (r) => entries(r).find((e) => e.full.includes('+'))?.full;
  // A row inside a joined id already has its other half. Left in, a later equal move could take it.
  const other = joinHalves(rows.filter((r) => !joinedId(r)));

  const groups = new Map();
  for (const row of rows) {
    const half = other.get(row.id);
    const key = joinedId(row) ?? (half ? [row.id, half.id].sort().join('+') : row.id);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(row.id, row);
  }

  // The moves the budget does not already hold as themselves.
  const moves = [];
  for (const legs of [...groups.values()].map((m) => [...m.values()])) {
    const live = legs.filter(open);
    const lead = legs.find((r) => toMinorUnits(r.amount) < 0) ?? legs[0];
    const target = ownMoveTarget(lead, mapping);
    const here = mapping[lead.account];
    // Two Savers kept as one Actual account: nothing moved as far as the budget is concerned.
    if (here === target) { plan.withinAccount += live.length; continue; }
    const minor = toMinorUnits(lead.charged ?? lead.amount);
    const [from, to] = minor < 0 ? [here, target] : [target, here];
    const move = { live, lead, target, from, to, amount: Math.abs(minor), day: dayOf(lead),
      ids: [lead, ...legs.filter((r) => r !== lead)].map((r) => r.id).join('+') };
    const found = legs.flatMap(entries);
    if (found.some((e) => isMove(move, e, txnsIn))) { plan.present += live.length; continue; }
    if (found.length) {
      move.problem = { reason: found.some((e) => e.isTransfer) ? 'mismatch' : 'unlinked',
        ids: [...new Set(found.map((e) => e.txnId))] };
    }
    const gapTo = (day) => Math.min(...legs.map((r) => Math.abs(Date.parse(dayOf(r)) - Date.parse(day)))) / DAY_MS;
    const near = handTransfers(move, txnsIn)
      .map((h) => ({ ...h, gap: gapTo(h.leg.date) })).filter((h) => h.gap <= windowDays);
    // What was entered before the start date records a move Up was not asked about, however near and
    // equal it looks. Last week's transfer is the usual one.
    move.hands = near.filter((h) => h.leg.date >= startDate);
    if (live.length) {
      for (const h of near) if (h.leg.date < startDate) plan.oldHands.set(h.leg.id, { hand: h.leg, from, to });
    }
    moves.push(move);
  }

  // An entry belongs to the move nearest to it, so this week's move cannot take last week's. Moves
  // below the floor and moves with a problem take part, or theirs would look free.
  const nearest = new Map();
  for (const { hands } of moves) {
    for (const h of hands) nearest.set(h.leg.id, Math.min(h.gap, nearest.get(h.leg.id) ?? Infinity));
  }
  const taken = new Set();
  moves.sort((a, b) => Date.parse(a.lead.date) - Date.parse(b.lead.date));
  for (const move of moves) {
    const { live, lead } = move;
    const hands = move.hands.filter((h) => h.gap === nearest.get(h.leg.id) && !taken.has(h.leg.id));
    const problem = move.problem
      ?? (hands.length > 1 ? { reason: 'several', ids: hands.map((h) => h.leg.id) } : null);
    if (problem) {
      if (live.length) plan.problems.push({ ...move, ...problem });
    } else if (hands.length) {
      const [{ leg, locked }] = hands;
      taken.add(leg.id);
      if (!live.length) continue;
      if (locked || (floor && leg.date <= floor)) plan.present += live.length;
      else plan.adopt.push({ ...move, hand: leg });
    } else if (live.length) {
      plan.writes.push({ ...move, day: bookDay(live.includes(lead) ? lead : live[0]) });
    }
  }
  return plan;
}
