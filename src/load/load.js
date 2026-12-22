import { baseCurrency } from './fx.js';
import { rowId, toMinorUnits } from '../row.js';
import { pairRows, namedAccount } from './transfers.js';
import { UP_TRANSFER, ownMoveTarget, planOwnMoves } from './up.js';
import { cleanPayee } from '../payee.js';
import { findAdoptions } from './adopt.js';

// How far apart a bank row and the hand entry it stands for may be dated, in days, inclusive.
const ADOPT_WINDOW_DAYS = 7;

// Trust alerts carry an SGT offset (`...+08:00`), the Wise API answers in UTC (`...Z`), and
// the calendar day used to be taken off the front of whichever string arrived. That booked
// every Wise movement between midnight and 08:00 SGT to the day before, and at a month
// boundary into the previous MONTH — the one error a budget cannot correct for itself, since
// it moves real spend into a period that was already closed. Both sources now resolve to the
// Singapore day explicitly.
//
// Plain arithmetic rather than Intl, deliberately: Singapore has been a fixed UTC+8 with no
// DST since 1982, so there is no rule to get wrong, and this cannot depend on how much ICU
// data the runtime image happens to ship.
export function sgDay(isoish) {
  return new Date(new Date(isoish).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Which dates need an FX rate fetched, and which rows are in scope at all. Both live HERE, in the
// same file as the `sgDay(row.date)` that loadRows looks the rate up by, because the derivation
// and the lookup MUST agree on how a date is derived and previously did not: the caller in bin/
// used `slice(0, 10)`, the UTC day, so every foreign row stamped 16:00-24:00 UTC bought a rate
// under a key nobody would request and the lookup then threw, taking the whole batch down. A
// comment in that caller told it to use sgDay and the line below it did not. Co-located functions
// with a test beat a comment asking another file to agree.
//
// inScope filters the reconciliation floor the same way loadRows does, so a run whose only
// foreign rows are already reconciled does not need the rate service to be up.
export function inScope(rows, reconciledThrough = null) {
  return rows.filter((r) => !reconciledThrough || bookDay(r, reconciledThrough) > reconciledThrough);
}

// The calendar day a row belongs to. Up stamps each transaction with an offset and shows it under
// that day, so an Up row takes the day as written. Every other source resolves to Singapore.
const dayOf = (row, stamp = row.date) => (row.source === 'up' ? stamp.slice(0, 10) : sgDay(stamp));

// The day a row is written under. It is the row's own day, except for a row that was still held
// when that day was reconciled (`settled`, which only Up rows carry). That row was in no feed then,
// so skipping it would lose it for good, and its own day is closed, so it takes the day it settled.
function bookDay(row, reconciledThrough) {
  const day = dayOf(row);
  return row.settled && reconciledThrough && day <= reconciledThrough ? dayOf(row, row.settled) : day;
}

// The mapping key prefix that records a measurement: this account's bank sends no inbound
// alert. Same convention as `pot:`, and it lives in mapping.json for a reason beyond tidiness —
// the entries name real account keys, and every account digit in a committed file must be 0000.
// See mapping.example.json for the shape.
//
// Exported so bin/actual-mail-load.js's orphan-licence warning cannot drift from the prefix
// this file actually honours: a mismatched copy there would warn about nothing while real
// orphan licences stayed silent, which is the failure the warning exists to catch.
export const NO_INBOUND_ALERT = 'no-inbound-alert:';

// The mapping key prefix that says: this source account is deliberately OUTSIDE the budget.
// Same convention as `pot:` and `no-inbound-alert:`, and the value is null because there is no
// Actual account to name — which also keeps the key out of the `Object.values(mapping)` scan
// that fetches each account's existing transactions.
//
// This exists because Wise holds a balance per currency but the budget carries ONE Wise account,
// denominated in the base currency. Without it a `wise-aud` row resolves to that SGD account and
// takes the FX path, inventing an SGD debit for money that never moved in SGD. Removing the
// mapping key instead is not the same fix: the loader hard-errors on an unmapped account, so a
// single foreign movement would fail the whole run rather than one row.
//
// The licence BEATS a real key rather than replacing it, so a key left in place from before is
// inert rather than contradictory.
export const UNTRACKED = 'untracked:';

// ponytail: a partition, not a filter plus a count. The caller needs both halves — the rows to
// keep and how many were set aside — and returning one and recomputing the other is how a
// dropped row stops being counted.
export function splitUntracked(rows, mapping) {
  const keys = new Set(Object.keys(mapping)
    .filter((k) => k.startsWith(UNTRACKED)).map((k) => k.slice(UNTRACKED.length)));
  const tracked = [];
  const untracked = [];
  for (const row of rows) (keys.has(row.account) ? untracked : tracked).push(row);
  return { tracked, untracked };
}

export function fxDatesFor(rows, base = baseCurrency()) {
  return rows.filter((r) => !r.charged && r.currency !== base).map((r) => sgDay(r.date));
}

export function toActualTxn(row, fx = null, txnDate = dayOf(row)) {
  // `charged` is what the bank took, in the currency the Actual account is kept in, whatever the
  // budget's base currency is. It is final, so there is nothing to convert.
  const foreign = !row.charged && row.currency !== baseCurrency();
  if (foreign && !fx) throw new Error(`no FX rate for ${row.currency} on ${sgDay(row.date)}`);

  let amount;
  // The note field belongs to the user. A source:type tag on every row said nothing the
  // account and payee didn't already say, and it crowded out hand-written notes.
  // FX rows below are the exception: their note carries a warning, not a label.
  let notes = null;

  if (foreign) {
    // The only float in a money path, and only because the rate itself is one. Acceptable
    // solely because these rows are declared estimates and say so in their note.
    //
    // A markup is a spread the bank keeps, so it ALWAYS costs the customer: a debit takes more
    // out than mid-market, a credit puts less back in. So the sign selects the direction —
    // (1 + markup) on money out, (1 - markup) on money in.
    //
    // `signed * (1 + markup)` is the obvious form and is wrong for credits: it moves a refund
    // further from zero, crediting MORE than mid-market, so a refund came out wrong by twice the
    // markup in the customer's favour and reconciliation would chase it as a real discrepancy.
    // `Math.abs(signed) * (1 + markup) * Math.sign(signed)` looks like a fix and is the same
    // expression — that version was written here first and the test below refuted it.
    // trust-sg.js emits refunds and cancellations as positive rows, so this path is live.
    const signed = Number(row.amount);
    const spread = signed < 0 ? 1 + fx.markup : 1 - fx.markup;
    // Math.round breaks an exact half UPWARDS, which on a negative amount rounds toward zero:
    // -13540.5 became -13540 while +13540.5 became 13541, so a tie favoured the customer in
    // both directions. Rounded away from zero on both sides instead, so the sign of a row can
    // never change its magnitude.
    const cents = signed * fx.rate * spread * 100;
    amount = cents < 0 ? -Math.round(-cents) : Math.round(cents);
    const rateNote = fx.rateDate === txnDate
      ? `ECB ${fx.rateDate}`
      : `ECB rate date ${fx.rateDate}`;
    notes = `FX ${row.currency} ${row.amount.replace('-', '')} @ ${fx.rate.toFixed(6)} est `
      + `(${rateNote} +${(fx.markup * 100).toFixed(2)}%) - verify at settlement`;
  } else if (row.charged) {
    amount = toMinorUnits(row.charged);
    if (row.currency !== row.charged_currency) notes = `${row.currency} ${row.amount.replace('-', '')}`;
  } else {
    // Integer arithmetic on the decimal string. Math.round(Number('19.99') * 100) is the
    // obvious alternative and is wrong often enough to matter.
    amount = toMinorUnits(row.amount);
  }

  return {
    date: txnDate,
    amount,
    // Cleaned for display, raw kept as imported_payee so rules matching the bank's text still
    // fire. The transfer branches in loadRows swap payee_name for a transfer payee id.
    payee_name: cleanPayee(row.payee),
    imported_payee: row.payee,
    imported_id: row.id,
    // The alert IS the bank confirming the transaction, so these land cleared. FX rows are
    // still estimates and say so in their note — cleared means "the bank did this", not
    // "the amount is final".
    cleared: true,
    notes,
  };
}

export async function loadRows(rows, mapping, api, rateLookup = () => null, opts = {}) {
  const { reconciledThrough = null, transferPayeeFor = null, onTransfer = () => {},
          onDelete = () => {}, onAdopt = () => {}, onPlainMove = () => {},
          onAdoptMove = () => {}, onMoveProblem = () => {}, onOldHand = () => {},
          upStartDate = null, correctionPayees = new Set() } = opts;
  const byAccount = new Map();
  const legacyIds = new Map();
  let converted = 0;
  let transfers = 0;
  let transfersAlreadySeparate = 0;
  let transfersRelinked = 0;
  let mirrorsCleared = 0;

  // The floor is applied HERE rather than inside the loop, because transfer pairing must see
  // exactly the rows that will be written. A pair whose other leg is already reconciled is
  // not a pair, and pairing before the floor would book half a transfer against a leg that
  // was then dropped. inScope() is the same function bin/actual-mail-load.js validates the
  // mapping against, so the two cannot disagree about what "in scope" means.
  //
  // Reconciliation is a human action, and anything up to and including the reconciled date is
  // settled. Importing it would be backfill into an already-balanced account. inScope compares
  // the same Singapore day the row is written with: a UTC-derived day would drift a Wise row
  // across the floor and drop it permanently, counted only as `skipped`, which nothing surfaces.
  // Untracked rows come out BEFORE the floor, before pairing and before the FX path, because
  // every one of those would otherwise treat the row as money in this budget: pairing could
  // match it as a transfer leg, and the mapped-but-untracked account would take it at the
  // rate lookup. Counted separately from `skipped`, which means "already reconciled" and is a
  // different fact about a different row.
  const { tracked, untracked } = splitUntracked(rows, mapping);
  // Without it an entry logged by hand before Up was switched on can be taken for a new one.
  if (!upStartDate && tracked.some((r) => r.source === 'up')) throw new Error('Up rows need UP_START_DATE');
  const scoped = inScope(tracked, reconciledThrough);
  const skipped = tracked.length - scoped.length;
  // A pot move is two-sided by definition and the pot side is inside the budget, so setting one
  // aside because the account it LEFT is untracked would lose an arrival that really happened —
  // the quiet loss this loader exists to prevent. A hard error, exactly as an unmapped account
  // is, and unconditionally: gating it on the pot being mapped inverted the reason for it, since
  // an unmapped pot was the case with the LEAST configuration and so the quietest failure.
  // Floor-gated like every other hard error here — a row the operator reconciled weeks ago was
  // never going to be written, and aborting an hourly cron over it stops the feed until someone
  // edits the mapping.
  for (const row of inScope(untracked, reconciledThrough)) {
    if (row.type === 'pot_transfer') {
      throw new Error(`row leaves untracked account "${row.account}" for pot "${row.payee}", `
        + 'which is in the budget — one side of a pot move cannot be untracked');
    }
  }

  // A caller that cannot resolve transfer payees degrades to ordinary transactions rather
  // than throwing. bin/actual-mail-load.js always supplies one.
  const canTransfer = typeof transferPayeeFor === 'function';
  // Accounts whose bank was MEASURED to send no inbound alert, and nothing else. Named rather
  // than inferred, so adding one is a deliberate act — the same shape as NO_SPREAD_SOURCES in
  // fx.js, and for the same kind of reason: an exemption that is only true because somebody
  // went and checked.
  const noInboundAlert = new Set(Object.keys(mapping)
    .filter((k) => k.startsWith(NO_INBOUND_ALERT)).map((k) => k.slice(NO_INBOUND_ALERT.length)));
  // Split on '+', because a transfer's imported_id joins the ids of BOTH rows it stands for.
  // Reading it back as one opaque string would let either leg re-import. The joined id goes
  // into the set WHOLE as well as in parts: nothing can match it — a part and a legacy id
  // are both single digests — but it is what lets the filter below tell an already-written
  // transfer apart from a pair whose legs are in the budget separately, and without it every
  // healthy re-run of every transfer reported a phantom split pair. A sha256 hex digest
  // never contains '+'.
  //
  // Read RUN-WIDE, before the first write, because a transfer's record lives in only ONE of
  // the two accounts it spans: the written leg carries the joined id and the leg Actual
  // mirrors for us carries no imported_id at all. Deduping a batch against its own account
  // alone therefore looked in the wrong place for the mirrored side, and the credit leg was
  // written a second time on top of money already booked. Both orderings reach it — the pair
  // first and then the credit leg alone, or the credit leg alone and then the pair — and
  // neither needs a re-piped file: SOURCE FAILED lines in runs/run.log mean one source being
  // down for a run is a path this system has already taken.
  //
  // CURRENT ids union run-wide, LEGACY ids stay per account, and that split is deliberate. A
  // row id hashes the account, so the same id under another account means that row was
  // written there under an earlier mapping and suppressing it is right — the money is booked,
  // just where the old mapping pointed. A legacy id hashes only source and raw_ref, so a
  // run-wide legacy match would re-open the loss recorded above legacyIds: one Wise balance
  // conversion appears in both balance statements under a single referenceNumber, so its two
  // legs share one legacy id, and where those balances map to different Actual accounts the
  // second leg would silently vanish as already present.
  // From the scoped ROWS, not the written transactions, because those exclude the suppressed
  // leg by construction. Two legs thirty seconds apart still fall on different Singapore days
  // across midnight, and a window built from the written side then covered only the written
  // leg's day: the right accounts read over the wrong dates, and the duplicate came back.
  //
  // An Up row can have two days, and may be in the budget under its own from before the floor passed
  // it. Its own moves are matched below the floor too, so those days are read as well.
  const ownRows = canTransfer ? tracked.filter((r) => ownMoveTarget(r, mapping)) : [];
  const dates = scoped.length === 0 ? [] : [...scoped.flatMap((r) => [dayOf(r), bookDay(r, reconciledThrough)]),
    ...ownRows.map((r) => dayOf(r))].sort();
  const seen = new Set();
  const seenInAccount = new Map();
  const present = new Map();
  // Every transaction each account returned, hand entries included, for adoption below. The read
  // is widened by the adoption window on both sides because a hand entry is typed when the money
  // moves and the bank's row can carry a different day: a refund typed on the 27th whose alert
  // says the 22nd is outside a range built from the rows alone. Widening only adds rows to the
  // dedupe sets, and an id is deterministic, so a row found further out is still the same row.
  const accountTxns = new Map();
  const shiftDay = (ymd, days) => new Date(Date.parse(`${ymd}T00:00:00Z`)
    + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  // One read per MAPPED account, not per written-to account: an account with nothing to write
  // this run is exactly where a mirrored leg hides. No rows means no reads at all, rather than
  // asking the API for a date range this run has no dates for.
  //
  // Ahead of the row loop, not just ahead of the writes, because what the budget already holds
  // decides which pairs are pairs at all — see the pair filter below. Outside the try for the
  // same reason, which costs nothing: that catch exists to sync PARTIAL writes, and a read
  // failing here throws with nothing written, exactly what the catch would have concluded.
  //
  // ponytail: one read per mapped account, so this scales with the MAPPING rather than with
  // the batch — a run importing one row still reads every account. Fine at a handful of
  // accounts. If that stops being true, narrow it to the accounts a row could dedupe against:
  // the accounts being written to, plus the transfer target of every detected transfer.
  for (const accountId of dates.length ? new Set(Object.values(mapping).filter(Boolean)) : []) {
    const local = new Set();
    const txnsHere = await api.getTransactions(accountId,
      shiftDay(dates[0], -ADOPT_WINDOW_DAYS), shiftDay(dates.at(-1), ADOPT_WINDOW_DAYS));
    accountTxns.set(accountId, txnsHere);
    for (const t of txnsHere) {
      if (!t.imported_id) continue;
      const id = String(t.imported_id);
      local.add(id);
      seen.add(id);
      // The transaction itself, not just its id, because relinking a pair whose counterpart is
      // already here has to delete that row and must first know whether it is safe to: a
      // reconciled row is one the human has balanced, and a row that is already a transfer is
      // not stale at all. Both parts of a joined id point at the same object.
      const info = { txnId: t.id, accountId, full: id, date: t.date,
        reconciled: Boolean(t.reconciled), isTransfer: Boolean(t.transfer_id),
        // Categorised or annotated: someone (or a rule they wrote) filed it, and a relink delete
        // would throw that away. Whitespace-only notes are not a note.
        touched: Boolean(t.category) || Boolean(t.notes && String(t.notes).trim()),
        // A split parent is returned grouped and deleting it deletes every child with it, so the
        // categories the human typed go too. Not money, but not ours to throw away either.
        isSplit: Boolean(t.is_parent || t.subtransactions?.length),
        // A row satisfying a schedule. Delete it and Actual shows that schedule as unpaid again,
        // which invites the human to enter it by hand — and the worked example this feature is
        // built around, a monthly transfer, is exactly what people schedule.
        scheduled: Boolean(t.schedule) };
      // An ARRAY, not a single entry. The same imported_id legitimately exists in two accounts
      // after a mapping change - the dedupe comments above describe exactly that - and a
      // last-wins map hid the second copy. A relink then deleted one, wrote the transfer over the
      // top, and the surviving copy plus Actual's mirrored leg DOUBLED the money, silently.
      const add = (k) => { if (!present.has(k)) present.set(k, []); present.get(k).push(info); };
      add(id);
      for (const part of id.split('+')) { local.add(part); seen.add(part); if (part !== id) add(part); }
    }
    seenInAccount.set(accountId, local);
  }

  // Moves between your own accounts that Up itself identifies: decided in up.js, written below, and
  // no part of the pairing that follows.
  const own = planOwnMoves(ownRows, mapping, { present, txnsIn: accountTxns, dayOf,
    bookDay: (r) => bookDay(r, reconciledThrough), open: (r) => inScope([r], reconciledThrough).length > 0,
    floor: reconciledThrough, startDate: upStartDate, windowDays: ADOPT_WINDOW_DAYS });
  const ownIds = new Set(ownRows.map((r) => r.id));
  const upAccounts = new Set(tracked.filter((r) => r.source === 'up').map((r) => mapping[r.account]));

  const { pairs, ambiguous, contested } = canTransfer
    ? pairRows(scoped, mapping)
    : { pairs: [], ambiguous: 0, contested: new Set() };

  // A pair is only a pair against what the budget ALREADY holds, which is why the read above
  // happens first. Refusing a pair outright used to take the new leg down with it: the monthly
  // UOB-to-Trust transfer had its Trust credit in the budget from months of runs and its UOB
  // debit brand new — UOB was not mapped until today — and the whole pair was dropped, reported
  // only as `transfersAlreadySeparate`, a name that says both legs are present. The UOB account
  // was short by the full amount and nothing said so.
  //
  // Three cases, and only the third is new. Already written as a transfer: keep it, and the
  // dedupe below counts it alreadyPresent — NOT as a split pair, which would be the phantom
  // alarm this file already fixed once. Neither leg in the budget: write the transfer. One leg
  // present: not a pair at all. Both rows go through as ordinary transactions, the dedupe drops
  // the leg that is already there and writes the one that is not, and the count says a transfer
  // was left unlinked. Superseded 2026-08-28: such a pair is now RELINKED, the stale row deleted and the
  // pair written fresh. See the relink branch below and docs/DECISIONS.md.
  //
  // Known gap, deliberately not solved: this tests CURRENT ids only, so a leg sitting under a
  // pre-account legacy id is invisible here and the pair is kept and written. What happens next
  // depends on WHICH leg, because the dedupe's legacy check only ever consults the written
  // account's set. Out leg: the transfer is filtered there, the leg is dropped, and nothing is
  // reported — a loss. Into leg: nothing looks in that account at all, so the transfer is
  // written, Actual mirrors a credit beside the legacy row, and the into account is DOUBLED.
  // The window is narrow either way: legacy ids stopped being written on 2026-08-06 and no row
  // below the reconciliation floor is in scope to collide.
  // One idea, two sources: a row with ANY evidence of a counterpart may not invent a leg from
  // its payee. A licence is a claim about a bank; a row is that bank's own behaviour, and
  // behaviour beats a claim. Contested rows seed the set — pairing refused them for having two
  // candidates, which is more evidence of a counterpart than a pair, not less — and the legs of
  // budget-refused pairs are added below.
  //
  // What still falls through is a counter-leg pairing never considered a candidate at all:
  // further apart than WINDOW_MS, or a different currency. Closing that would mean the general
  // search for an opposing row that was deliberately declined; this uses only evidence pairRows
  // has already computed.
  const refused = new Set(contested);

  // A second pairing pass over ALL rows, not just the in-scope ones, purely for evidence.
  // pairRows above runs on `scoped`, so a counter-leg on or below the reconciliation floor is
  // invisible to it: the surviving leg has no partner, is not contested, and walks into the
  // payee path to invent a leg beside money that is already booked. The trigger is not an edge
  // case — re-piping an archive from runs/ after the floor has moved past part of it splits a
  // pair across the floor, and the README tells you to concatenate and re-pipe archives.
  //
  // Evidence ONLY. Nothing here changes which rows are written: a row below the floor is still
  // skipped, and a pair straddling the floor is still not booked as a transfer. It widens
  // `refused`, so the licence stands down where a counterpart demonstrably exists.
  //
  // ponytail: a second quadratic pass over a batch of tens of rows, which is nothing at this
  // size against a silent doubling. If batches ever grow, index candidates by currency and
  // absolute minor amount instead of comparing every row with every other.
  const inScopeIds = new Set(scoped.map((r) => r.id));
  // `tracked`, not `rows`: an untracked row is never written, so Actual can never mirror it
  // and it can never be the counterpart this pass is looking for. Counting it as evidence
  // silently downgraded a real internal transfer to an ordinary spend, with no `ambiguous`
  // and no `left unlinked` count to show it. It still sees rows the FLOOR skipped, which is
  // what this second pass is for — splitUntracked runs before inScope, so that is unchanged.
  const all = canTransfer ? pairRows(tracked, mapping) : { pairs: [], contested: new Set() };
  for (const id of all.contested) refused.add(id);
  for (const { out, into } of all.pairs) {
    if (inScopeIds.has(out.id) !== inScopeIds.has(into.id)) {
      refused.add(out.id);
      refused.add(into.id);
    }
  }
  // Deleting is optional capability, not a requirement: an external caller may pass a
  // two-method api, and that must keep the old reporting behaviour rather than throw on a
  // missing method. scripts/verify-scratch.js passes the whole module, so it does delete.
  const canDelete = typeof api.deleteTransaction === 'function';
  // Clearing the mirror is optional capability too, for the same reason deleting is: an
  // external caller may pass an api without it, and the transfer must still be booked.
  const canClear = typeof api.updateTransaction === 'function';
  const mirrors = [];
  // Pairs already linked in the budget under their own single ids. Both legs are accounted
  // for — one as the row itself, the other as the mirror Actual made — so neither is written.
  const alreadyLinked = new Set();
  const toDelete = [];
  // A deleted row's ids must leave the dedupe sets, or the transfer we are about to write is
  // filtered out as already present and the money disappears with the row.
  const forget = (info) => {
    const parts = [info.full, ...info.full.split('+')];
    for (const p of parts) seen.delete(p);
    const local = seenInAccount.get(info.accountId);
    if (local) for (const p of parts) local.delete(p);
  };

  const booked = pairs.filter(({ out, into }) => {
    if (seen.has(`${out.id}+${into.id}`)) return true;
    if (!seen.has(out.id) && !seen.has(into.id)) return true;

    // The legs of one transfer routinely arrive in different runs — an email leg and an API leg
    // straddling the hourly boundary — and reporting that forever never makes it a transfer.
    // Delete the stale row and write the pair fresh, which uses only the create path already
    // proven above. Converting the existing row in place is NOT used: Actual accepts the payee
    // change and silently declines to create the counterpart, which cost a live 2.53 on
    // 2026-08-28 before it was noticed.
    //
    // Refused, and left to the old reporting, whenever the row present is settled or a person has
    // touched it — reconciled, dated on or before the floor, categorised, carrying notes — or is
    // already part of a transfer (it is not stale). All deliberately conservative: the cost of
    // reporting is a missing link, the cost of deleting the wrong row is money or someone's work.
    const at = (id) => present.get(id) ?? [];
    const stale = [...new Set([out.id, into.id].flatMap(at))];

    // Already a transfer, just not under a joined id — which is what a pair linked by hand in the
    // Actual UI looks like: `transfer_id` set, its own single imported_id, so the joined-id early
    // return above cannot see it. There is nothing to do and nothing wrong, so it must not land in
    // the "left unlinked" count, which would then fire on every run forever over a pair that IS
    // linked. Same class as the count that once said both legs were present when one was dropped.
    // Still refused, so the licence stands down: a counterpart demonstrably exists.
    if (stale.some((e) => e.isTransfer)) {
      refused.add(out.id);
      refused.add(into.id);
      // BOTH legs, not just the one holding the imported_id. A transfer has a mirrored side that
      // Actual created and that carries no imported_id of its own, so the dedupe cannot see it —
      // and this pair's other row IS that side. Letting it through writes the money a second
      // time, beside a mirror nothing can match it against.
      alreadyLinked.add(out.id);
      alreadyLinked.add(into.id);
      return false;
    }
    // Every refusal below costs a link and nothing else. Deleting the wrong row costs money or
    // work the human cannot get back, so each one errs the same way.
    const safe = stale.every((e) => (
      !e.isTransfer            // already linked, so not stale at all
      && !e.reconciled         // the human balanced that period; a delete unbalances it
      // Settled history by the floor's own definition, whatever the flag says. The dedupe read
      // reaches a week behind the earliest row, so a leg in that history can be found here.
      && !(reconciledThrough && e.date && e.date <= reconciledThrough)
      // A person's work: a category or a note goes with the row and nothing brings it back. This
      // is also what keeps an ADOPTED hand entry safe — it carries the leg's imported_id after
      // adoption, so a later run seeing both legs would otherwise find it here as the stale leg.
      && !e.touched
      && !e.isSplit            // deleting the parent deletes the categories they typed
      && !e.full.includes('+') // a joined id stands for TWO source rows, not this one
      && !e.scheduled          // deleting it re-opens the schedule as unpaid
    ));
    // And exactly one row per id: two copies means the tool cannot know which the human wants.
    const unambiguous = [out.id, into.id].every((id) => at(id).length <= 1);
    // The replacement write has to be able to LAND. The dedupe filter also tests pre-account
    // legacy digests against the written account's set, so a movement present under both a
    // legacy and a current id would have its current row deleted here and its replacement
    // filtered there: money gone, nothing written, and `imported` zero so nothing even reports
    // it. Narrow - legacy ids stopped being written on 2026-08-06 - and the cheapest possible
    // guard against the worst outcome in this function.
    const writeAccount = mapping[out.account];
    const legacyHere = seenInAccount.get(writeAccount);
    const writable = !legacyHere || ![out, into]
      .filter((r) => r.source && r.raw_ref)
      .some((r) => legacyHere.has(rowId(r.source, r.raw_ref)));
    if (canDelete && stale.length && safe && unambiguous && writable) {
      for (const e of stale) { toDelete.push(e); forget(e); }
      transfersRelinked += 1;
      return true;
    }
    transfersAlreadySeparate += 1;
    // BOTH legs, because refusing the pair also drops them out of `pairedOut`, and a row with
    // no partner falls through to the payee path below and may invent a leg into the very
    // account whose real row is sitting in this same batch. We refused these two over budget
    // state, not over evidence: pairRows had already identified them as one movement.
    refused.add(out.id);
    refused.add(into.id);
    return false;
  });

  // Every row pairRows matched as one leg of a transfer, in either pass, whether or not the pair
  // was booked. A refused pair's legs go through below as ordinary rows with no transfer payee, but
  // they are still a transfer's legs, never the bank's copy of a hand entry, so adoption skips them
  // (the transaction objects are collected in `notAdoptable` as they are built).
  const pairedLegs = new Set([...pairs, ...all.pairs].flatMap(({ out, into }) => [out.id, into.id]));
  const notAdoptable = new Set();

  // The written leg's target and partner, and the set of legs Actual will create for us.
  const pairedOut = new Map(booked.map(({ out, into }) => [out.id, into]));
  const suppressed = new Set([...booked.map(({ into }) => into.id), ...alreadyLinked]);
  // Keyed by the transaction OBJECT, not its imported_id: two rows in one batch can carry one
  // id, and the object is what the dedupe filter hands back.
  const transferTo = new Map();
  // Up rows written as ordinary that are, or may be, moves between your own accounts: one to an Up
  // account that is not mapped, or any bank transfer while no up-transfer key exists to judge it by.
  const plain = new Set();
  const hasUpRule = Object.keys(mapping).some((k) => k.startsWith(UP_TRANSFER));

  const queue = (accountId, txn) => {
    if (!byAccount.has(accountId)) byAccount.set(accountId, []);
    byAccount.get(accountId).push(txn);
  };
  for (const { lead, target, ids, day } of own.writes) {
    const txn = toActualTxn(lead, null, day);
    delete txn.payee_name;
    delete txn.imported_payee;
    txn.payee = transferPayeeFor(target);
    txn.imported_id = ids;
    transferTo.set(txn, target);
    queue(mapping[lead.account], txn);
  }

  for (const row of scoped) {
    // The mirror of this leg is created by Actual from the other side, so writing it here
    // would double the money. Its id still reaches the budget, joined onto the written
    // leg's imported_id below, which is what stops it re-importing later.
    if (suppressed.has(row.id) || ownIds.has(row.id)) continue;

    const txnDate = bookDay(row, reconciledThrough);

    const accountId = mapping[row.account];
    // A silently dropped account is exactly the quiet data loss this project exists to
    // avoid, so an unmapped account is a hard error.
    if (!accountId) throw new Error(`no Actual account mapped for "${row.account}"`);
    // The source goes to the lookup: the markup models a bank's spread and an API source that
    // reports the currency it holds charged none. See NO_SPREAD_SOURCES in fx.js.
    const fx = row.charged || row.currency === baseCurrency() ? null : rateLookup(txnDate, row.currency, row.source);
    if (fx) converted += 1;

    const txn = toActualTxn(row, fx, txnDate);
    if (row.source === 'up' && (row.type === 'own_transfer'
      || (!hasUpRule && (row.type === 'transfer_in' || row.type === 'transfer_out')))) plain.add(txn);
    if (pairedLegs.has(row.id)) notAdoptable.add(txn);
    if (row.type === 'pot_transfer') {
      // The pot is its own Actual account, so this is a transfer between two accounts, not
      // a spend. Actual links both sides when the payee is the target's transfer payee.
      const potAccountId = mapping[`pot:${row.payee}`];
      if (!potAccountId) throw new Error(`no Actual account mapped for pot "${row.payee}"`);
      // imported_payee goes too: Actual runs payee rules on it, and a transfer is not a merchant.
      delete txn.payee_name;
      delete txn.imported_payee;
      txn.payee = transferPayeeFor(potAccountId);
    } else if (canTransfer) {
      // Two ways to know this row is an internal transfer, and both are needed because the
      // banks are asymmetric. A paired partner row is the evidenced case: two rows, one
      // movement. A payee naming one of your own accounts is the other, and it INVENTS the far
      // leg from a string — which is safe only where the receiving bank cannot produce a row of
      // its own to be booked beside it.
      //
      // Ungated, it doubled money. A debit naming its target got a transfer, Actual mirrored a
      // credit into that target, and the target's own inbound alert then imported as a third
      // row: the money arrived twice. Pairing alone does not save you, because pairing refuses
      // whenever it is not certain, and a refusal used to drop straight through to here. Those
      // refusals no longer do: `refused` above bars the legs of a budget-refused pair, every
      // contested row, and both legs of a pair the reconciliation floor splits. What still falls
      // through is a counter-leg pairing never treated as a CANDIDATE, and there are four ways
      // to be that — further apart than WINDOW_MS, a different currency, a pot transfer (which
      // pairRows excludes from `eligible`, since pot moves have their own branch above), or a
      // different run, because a source down for a run (SOURCE FAILED in runs/run.log) separates
      // the legs into batches that never meet. Those four are what the licence carries alone,
      // which is why it has to be a measurement.
      //
      // So the list is the licence, and it is a measurement rather than an opinion. UOB was
      // checked on 2026-08-27: a transfer into it produced a debit alert from the sending bank
      // and nothing from UOB, still nothing seven minutes later, against outbound alerts that
      // normally arrive within thirty seconds. Adding an account here means making that same
      // measurement. A named account without one is an ordinary payee, exactly as an unmapped
      // account key already is.
      const partner = pairedOut.get(row.id);
      const named = (partner || refused.has(row.id)) ? null : namedAccount(row, mapping);
      const targetKey = partner ? partner.account : (noInboundAlert.has(named) ? named : null);
      const targetId = targetKey ? mapping[targetKey] : null;
      // A payee naming the row's OWN account is not a transfer, it is a note to self.
      if (targetId && targetId !== accountId) {
        delete txn.payee_name;
        delete txn.imported_payee;
        txn.payee = transferPayeeFor(targetId);
        // Both ids, so the leg Actual creates for us — which carries no imported_id of its
        // own — cannot come back as a standalone duplicate on the next run.
        if (partner) txn.imported_id = `${row.id}+${partner.id}`;
        // Recorded here, COUNTED after the dedupe. This loop only detects; whether anything is
        // written is decided by the filter below. Counting here made a re-run that wrote
        // nothing still report a transfer and fire onTransfer again — an alarm about money
        // repeating on every run, which teaches the reader to stop reading the run line.
        transferTo.set(txn, targetId);
      }
    }

    // ponytail: transitional. Rows imported before the account joined the row id carry
    // sha256(source\0raw_ref) as their imported_id in the budget; the dedupe below checks that
    // id as well as the current one so nothing already imported comes back as new spend. No
    // migration, no imported_id in the live budget is ever rewritten — only the NEW id is
    // written from here on. Delete this map and the second `seen.has` once
    // ACTUAL_MAIL_RECONCILED_THROUGH is past the last run made under the old id, because from
    // that point no old-id row is in scope to collide with.
    //
    // A LIST, because a transfer's transaction stands for two rows and either one could be
    // sitting in the budget under a pre-account id. Storing only the written leg's legacy id
    // would let the suppressed leg re-import from a pre-2026-08-06 budget entry.
    if (row.source && row.raw_ref) {
      const legacy = [rowId(row.source, row.raw_ref)];
      const partner = pairedOut.get(row.id);
      if (partner?.source && partner.raw_ref) legacy.push(rowId(partner.source, partner.raw_ref));
      legacyIds.set(txn.imported_id, legacy);
    }

    queue(accountId, txn);
  }

  // addTransactions, not importTransactions. Actual's importer fuzzy-matches an incoming
  // row against existing ones by amount and payee within a date window, and silently drops
  // it as already-seen. Two genuine spends of $3.18 and $8.30 on 2026-07-28 vanished that
  // way against hand-entered rows of the same amounts days earlier, while the run still
  // reported success. Dedup on our own deterministic imported_id instead: it matches the
  // same row and nothing else, and what it skips it counts out loud.
  let imported = 0;
  let alreadyPresent = own.present;
  let adopted = 0;
  let plainMoves = 0;
  let adoptAmbiguous = 0;
  try {
    // Before any write, so the transfer's mirrored leg cannot land beside the row it replaces.
    // Inside the try, because a delete that succeeds and a write that then fails is exactly the
    // partial state the catch below syncs and reports rather than hiding.
    for (const e of toDelete) {
      await api.deleteTransaction(e.txnId);
      onDelete(e);
    }
    for (const move of own.problems) {
      const { amount } = toActualTxn(move.lead);
      onMoveProblem({ reason: move.reason, ids: move.ids, date: move.day, amount, payee: move.lead.payee });
    }
    for (const old of own.oldHands.values()) onOldHand(old);
    // Only the id: the entry keeps its date, notes and category as they were typed. A caller whose
    // api cannot update still writes nothing, since the move is in the budget.
    for (const move of own.adopt) {
      if (!canClear) { alreadyPresent += move.live.length; continue; }
      await api.updateTransaction(move.hand.id, { imported_id: move.ids });
      adopted += 1;
      onAdoptMove({ date: move.day, amount: move.hand.amount, from: move.from, to: move.to, hand: move.hand });
    }
    for (const [accountId, txns] of byAccount) {
      const legacySeen = seenInAccount.get(accountId) ?? new Set();
      // The predicate ADDS to `seen`, which is what makes the filter dedupe the incoming batch
      // against ITSELF as well as against the account. Two rows carrying one imported_id were
      // both written before that: the account had neither yet, so neither was "already present".
      // Reachable by concatenating two archives from runs/, re-piping a file, or any upstream
      // double-delivery. It adds to the RUN-WIDE set, so a doubled batch dedupes against itself
      // across accounts too. The second test is the pre-account id, and it is the one thing
      // compared against this account alone — see legacyIds above and the split explained at
      // the fetch.
      const fresh = txns.filter((t) => {
        const parts = String(t.imported_id).split('+');
        const legacy = legacyIds.get(t.imported_id) ?? [];
        if (parts.some((p) => seen.has(p)) || legacy.some((l) => legacySeen.has(l))) return false;
        for (const p of parts) seen.add(p);
        return true;
      });
      alreadyPresent += txns.length - fresh.length;
      // A hand entry typed before the alert arrived is the same money with no imported_id, so
      // the dedupe above cannot see it and the row would be written beside it as a second copy.
      // Stamp the row's id onto the hand entry instead, which the next run's dedupe then sees.
      // Never a delete, and the human's payee, category and notes are left as they typed them.
      // Transfer rows (a `payee` set to a transfer payee) never enter: the transfer paths own
      // them, and a mirrored leg is not a hand entry. Nor does any leg pairRows matched, booked or
      // not (`notAdoptable` above), nor tend's balance correction (adopt.js). Needs
      // updateTransaction for the same reason
      // the mirror pass does: an external caller may pass an api without it. The dry-run sink
      // carries it inert, so a rehearsal reaches this same code and only reports.
      const adoptedHere = new Set();
      if (canClear) {
        const found = findAdoptions(fresh.filter((t) => !t.payee && !notAdoptable.has(t)),
          // An entry from before Up's start date is not the record of anything Up sent.
          (accountTxns.get(accountId) ?? []).filter((t) => !upAccounts.has(accountId) || t.date >= upStartDate),
          { floor: reconciledThrough, windowDays: ADOPT_WINDOW_DAYS, correctionPayees });
        for (const { txn, hand } of found.adopt) {
          await api.updateTransaction(hand.id, { imported_id: txn.imported_id, date: txn.date,
            imported_payee: txn.imported_payee, cleared: true });
          adoptedHere.add(txn);
          adopted += 1;
          onAdopt({ txn, hand, accountId });
        }
        // Left as ordinary imports. A guess between two candidates is how a hand entry gets
        // stamped with the wrong bank row, and a duplicate is the lesser fault.
        adoptAmbiguous += found.ambiguous.length;
      }
      const written = fresh.filter((t) => !adoptedHere.has(t));
      // runTransfers defaults to false, and without it a pot move debits the main account
      // and the pot side is never created — money that leaves and arrives nowhere.
      if (written.length) await api.addTransactions(accountId, written, { runTransfers: true });
      imported += written.length;
      // After the write, so `transfers` means "made this run" and the run log names a movement
      // of money exactly when one happened. A throw above reports nothing, matching the rows
      // that never landed.
      for (const t of written) {
        if (plain.has(t)) {
          plainMoves += 1;
          onPlainMove({ date: t.date, amount: t.amount, payee: t.imported_payee });
        }
        const to = transferTo.get(t);
        if (!to) continue;
        transfers += 1;
        onTransfer({ date: t.date, amount: t.amount, from: accountId, to });
        mirrors.push({ account: to, date: t.date, amount: -t.amount });
      }
    }

    // Actual makes the counterpart leg with `cleared: false`, whatever the leg we wrote says —
    // measured against a throwaway budget on 2026-08-28. So every transfer this loader booked
    // left one side unchecked, and three pot moves had been sitting that way since July. The
    // alert IS the bank confirming the movement and both sides of it happened, which is the same
    // argument toActualTxn already makes for the leg it writes.
    //
    // Deliberately narrow about what counts as ours: no `imported_id` (so Actual made it, not an
    // importer), a `transfer_id` (so it is a transfer leg), the transfer's own date, and exactly
    // the opposite amount. A hand-entered row someone left unchecked on purpose is their
    // business. Only ever sets cleared, never unsets it, so a re-run is a no-op.
    if (canClear) {
      for (const m of mirrors) {
        for (const t of await api.getTransactions(m.account, m.date, m.date)) {
          if (t.imported_id || !t.transfer_id || t.cleared || t.amount !== m.amount) continue;
          await api.updateTransaction(t.id, { cleared: true });
          mirrorsCleared += 1;
        }
      }
    }
  } catch (e) {
    // This loop writes one account at a time, and the caller syncs only once it returns. A throw
    // on the second account therefore left the first account's rows written to the LOCAL budget
    // and never synced — and the next run's dedupe reads that same local cache, sees the
    // imported_id and counts them `alreadyPresent`. Never rewritten, never resynced, invisible
    // forever, while every run afterwards reports healthy. (api.shutdown() does sync, inside its
    // own `catch {}`, so it cannot be relied on either.) Sync what landed, THEN rethrow: the run
    // still fails loudly, but the local cache is not lying to the retry.
    // `|| toDelete.length`: deletes run BEFORE the writes, so a write that throws leaves
    // `imported` at zero with a deletion already applied to the local cache. Gating the sync
    // on the write count meant the one case this catch exists for was the one it skipped.
    // `|| adopted`: an adoption is an update already applied to the local cache, so the next
    // run's dedupe would see its imported_id there whether or not the server ever did.
    if ((imported > 0 || toDelete.length || adopted > 0) && typeof api.sync === 'function') {
      // A failed sync here changes nothing worth reporting over the failure being rethrown —
      // that one is already fatal and names the real cause.
      try { await api.sync(); } catch { /* the original throw is the one that matters */ }
    }
    throw e;
  }
  return { imported, converted, skipped, alreadyPresent, untracked: untracked.length,
           transfers, transfersAlreadySeparate, transfersRelinked, mirrorsCleared, ambiguous,
           adopted, adoptAmbiguous, plainMoves, withinAccount: own.withinAccount,
           moveProblems: own.problems.length };
}
