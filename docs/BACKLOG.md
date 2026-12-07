# actual-mail — Backlog

> Item leaves on ship → FEATURES flips.

## Inbox

Raw drops go to [backlog/INBOX.md](backlog/INBOX.md).

## Triaged

- **Transient UNPARSED with no record of what.** An alert fired, the condition vanished, and
  `run.log` keeps no record of the offending message. The alert body carries it and the alert
  body is not kept, so the fix is to archive the offending subject line at the point `run.sh`
  still has it.
- **5 disclosed nits** from the review rounds, not yet picked up.
- **Off-host watchdog.** The one failure neither script can report is a missing `config.env`,
  since the alert webhook lives in it. Closing this needs a checker on a different host.
  Recorded as an idea in FEATURES, not yet a committed piece of work.
- **Cross-source double-count, narrowed 2026-08-27.** Two legs now pair and are written as one
  two-sided transfer where all five conditions hold — same currency, within two minutes,
  non-zero and equal and opposite, different resolved Actual accounts, and each the other's only
  candidate — so that case is no longer flagged by hand. Two cases are left. Legs that arrive in
  *different* runs are now **relinked** as of 2026-08-28, reversing the 2026-08-27 decision: the
  stale row is deleted and the pair written fresh. Built, not scheduled. Legs with more than one candidate between
  them are **refused as ambiguous** rather than guessed at and import separately, which is the
  intended behaviour and not a defect. **Cross-currency transfers are not detected at all**, since
  two legs in different currencies are not equal and opposite and identifying the pair would depend
  on an FX rate. Only that last one is genuinely unstarted work.
- ~~**`--source` accepts an unknown value silently.**~~ Closed 2026-08-05: `src/cli.js` rejects an
  unmatched `--source` with a non-zero exit naming the valid ids, covered by `test/cli.test.js`.
  Original note: **`--source` accepts an unknown value silently.** A typo exits 0 with zero rows
  and no diagnostic. Now that parser ids are a contributor-supplied namespace rather than two
  fixed literals, a typo is materially more likely.
- ~~**The parser id and the emitted `source` can diverge.**~~ Closed 2026-08-05: it is documented
  in `docs/WRITING-A-PARSER.md` under its own subsection, with the mechanism and a rule for
  contributors, and `test/fixture-coverage.test.js` enforces the directory naming. Original note:
  **The parser id and the emitted `source` can diverge.** `src/parsers/trust-sg.js` has id
  `trust-sg` and emits `source: 'trust'`, deliberately, because the row id hashes the source and
  changing it would break Actual's `imported_id` dedupe on every existing row. That divergence is
  part of the public contract and is documented nowhere.

## Building

Nothing in flight. The last shipped item was the public-release preparation: PII gate, redaction
by config, the rename to `actual-mail`, and one package with two bins.

## Deferred from the 2026-08-05 release DD gate

The gate raised 44 root issues. Groups B (money) and C (silent failure) were fixed in full that
day; these are the remainder, with the reason each was deferred rather than done.

- **A durable local ledger of written `imported_id`s.** Would fix three things at once: a deleted
  row returning (limitation 5), the dedup window being scoped to one account and one date range,
  and the read-then-write race (limitation 6). Deferred because it introduces a second source of
  truth about what was imported, and a ledger that drifts from the budget is worse than the
  window it replaces. `runs/*.jsonl` already carries every id, so the input exists.
- ~~**Undo for one run.**~~ Closed 2026-12-07: the loader prints `WROTE <date> <id>` for each
  transaction Actual accepted, run.sh saves them as `runs/written/<run>.ids`, and
  `bin/actual-mail-undo.js` reads that manifest and lists the matches, OPEN or CHECK. It never
  deletes. `--apply` was built and withdrawn after two review rounds: an imported_id cannot prove
  which run made a transaction (a later run re-imports the same id after a deletion, and Actual can
  merge a transfer mirror with an earlier import), and a split's transfer sits on its parts.
  Deleting by script needs the Actual transaction ids each run created, which `addTransactions`
  does not return.
- ~~**Retention on `runs/`.**~~ Closed 2026-12-07: the sweep deletes archives older than 400 days,
  after today's archive is written.
- ~~**`npm audit --audit-level=high` in CI.**~~ Closed 2026-12-07: the pin reached 26.12.0, which
  cleared `adm-zip`, and `npm audit fix` cleared mailparser's tree. CI fails on a high runtime
  advisory. Dependabot is still not set up.
- ~~**`npm ci --ignore-scripts` in the Dockerfile.**~~ Closed 2026-12-07 (#9).
- ~~**`USER node` in the Dockerfile.**~~ Closed 2026-12-07: run.sh hands `cache/` to uid 1000.
- ~~**A high-water mark for Wise.**~~ Closed 2026-12-07: run.sh widens the window back to the last
  clean run (`.last-clean`), up to 45 days, for every source.
- ~~**Range request for FX rates.**~~ Retry closed 2026-12-07: FX fetches use the shared retry
  policy plus a timeout retry. The range request was dropped, because the single-date endpoint is
  what serves a weekend its previous business day's rate.
- **README order.** A 119-line configuration reference sits ahead of "Known limitations", which
  starts 88% down the file — the facts that decide whether the tool fits you are ranked last.
- **The tutorial's worked example is only half executable.** Its published row id was wrong for
  months because nothing ran it; `test/row.test.js` now reads the id out of the doc and
  recomputes it, so that one number cannot drift again. The rest of the worked row — the nine
  other fields, and the parser itself — is still prose. Landing the example parser and fixtures
  in the tree, unregistered, makes `npm test` fail when any of it goes stale.
- ~~**Stop hardcoding counts in prose.**~~ Closed 2026-08-05: the last four wrong ones were
  removed rather than corrected, and a sweep finds no typed count left that the code could
  contradict. Original note: test and check counts drifted in nine places. Numbers that can be
  counted should not be typed.
