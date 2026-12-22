#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';
import { loadRows, sgDay, inScope, fxDatesFor, splitUntracked, NO_INBOUND_ALERT, UNTRACKED } from '../src/load/load.js';
import { UP_TRANSFER } from '../src/load/up.js';
import { fetchRates, makeRateLookup, DEFAULT_MARKUP } from '../src/load/fx.js';
import { ADJUST_PAYEE } from '../src/load/adopt.js';
import { flushSink, holdSink, rowsToSend } from '../src/sink.js';
import { readMapping, missingCredential, prepareSession, initOptions, downloadOptions,
  isSchemaTooNew, schemaRefusal } from '../src/session.js';

const USAGE = `actual-mail-load - normalised transaction rows on stdin -> Actual Budget

Usage: actual-mail --format jsonl | actual-mail-load

Reads one JSON object per line on stdin. Every setting comes from the environment:

  ACTUAL_SERVER_URL, ACTUAL_PASSWORD          your Actual server and its login
  ACTUAL_SYNC_ID, ACTUAL_BUDGET_PASSWORD      the budget file and its encryption password
  ACTUAL_MAIL_MAPPING                         path to mapping.json
  ACTUAL_MAIL_RECONCILED_THROUGH  YYYY-MM-DD  rows on or before this are skipped (required)
  ACTUAL_MAIL_DRY_RUN=1                       report what would be written, write nothing
  BASE_CURRENCY, FX_MARKUP                    see the README
  UP_START_DATE                               YYYY-MM-DD, required when stdin carries Up rows
  SINK_URL, SINK_TOKEN, SINK_ACCESS_ID, SINK_ACCESS_SECRET
                                              optional: post the rows written to a JSON feed

Exit 0 on success or on empty stdin, 1 on any refusal.
`;
// Ahead of the stdin read, or `--help` blocks on a terminal forever having printed nothing. CI's
// claim that "--help exits 0 on both entrypoints" held for this one only because `docker run`
// without -i hands it an empty stdin, so the step proved the COPY layout rather than the flag.
if (process.argv.includes('--help')) { process.stdout.write(USAGE); process.exit(0); }

// Anything derived from a row's own contents prints HERE, never to stderr. run.sh pipes this
// process's stderr straight into a Discord webhook body, so a last-four, a pot name, a payee or
// an amount written there leaves the host on the most ordinary failure this tool has — a new pot
// or an unmapped account in your first week. The extract half already follows this rule and says
// why (src/cli.js: "The Message-ID, never the subject"); the load half did not. stdout stays on
// the machine, so stderr gets counts and kinds and stdout gets the values.
//
// writeFileSync on fd 1, not console.log: stdout to a pipe is asynchronous and process.exit()
// truncates whatever has not flushed — which would silently drop exactly the line the operator
// needs to fix the run.
const local = (line) => writeFileSync(1, `${line}\n`);

// stdin is a trust boundary, not an internal call. The README invites these rows through other
// tools, and a hand-edited archive is an expected path — so this validates rather than assuming
// makeRow() was ever involved. Three failures were reachable without it: a bare JSON SyntaxError
// naming no line (piping the CSV from Quickstart step 3 into step 5 does exactly this), an
// amount like "1,234.56" reaching toMinorUnits() as NaN and being written as `amount: null`
// while the run reported success, and an empty id that can never be in the dedupe set and so
// re-imports on every run forever.
const AMOUNT = /^-?\d+\.\d{2}$/;
const rows = readFileSync(0, 'utf8').trim().split('\n').filter(Boolean).map((line, i) => {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    console.error(`stdin line ${i + 1} is not JSON. Expected one JSON object per line — `
      + 'if this is CSV, re-run the extract with `--format jsonl`.');
    process.exit(1);
  }
  for (const field of ['id', 'account', 'date', 'amount', 'currency']) {
    if (!row[field]) { console.error(`stdin line ${i + 1}: "${field}" is missing or empty`); process.exit(1); }
  }
  if (!AMOUNT.test(row.amount)) {
    console.error(`stdin line ${i + 1}: amount is not a plain decimal string `
      + '(no thousands separators, exactly two decimal places). The value is on stdout.');
    local(`stdin line ${i + 1}: amount "${row.amount}"`);
    process.exit(1);
  }
  if (Number.isNaN(new Date(row.date).getTime())) {
    console.error(`stdin line ${i + 1}: date is not a valid timestamp. The value is on stdout.`);
    local(`stdin line ${i + 1}: date "${row.date}"`);
    process.exit(1);
  }
  // Only Up rows carry these two, and `charged` is the figure written, so it is held to the same rule.
  if (row.charged !== undefined && !(AMOUNT.test(row.charged) && row.charged_currency)) {
    console.error(`stdin line ${i + 1}: charged is not a plain decimal string with a charged_currency.`);
    process.exit(1);
  }
  if (row.settled !== undefined && Number.isNaN(new Date(row.settled).getTime())) {
    console.error(`stdin line ${i + 1}: settled is not a valid timestamp.`);
    process.exit(1);
  }
  return row;
});

if (rows.length === 0) {
  console.error('no rows on stdin, nothing to do');
  process.exit(0);
}

// The mapping read and the credential check live in src/session.js, shared with actual-mail-tend,
// with the reasons for their wording.
const { mapping, error: mappingError, detail: mappingDetail } = readMapping(process.env.ACTUAL_MAIL_MAPPING);
if (mappingError) {
  console.error(mappingError);
  if (mappingDetail) local(mappingDetail);
  process.exit(1);
}

const missingKey = missingCredential(process.env);
if (missingKey) {
  console.error(`${missingKey} is not set. See the Configuration section of the README.`);
  process.exit(1);
}

const dryRun = process.env.ACTUAL_MAIL_DRY_RUN === '1';

// Reconciliation is a human action and reconciled history is settled, so the floor is
// mandatory for a real import — the failure mode it prevents is backfilling a balanced
// account, which is silent and tedious to undo.
const reconciledThrough = process.env.ACTUAL_MAIL_RECONCILED_THROUGH ?? null;
if (!dryRun && !reconciledThrough) {
  console.error('ACTUAL_MAIL_RECONCILED_THROUGH is not set (YYYY-MM-DD, the last date you '
    + 'reconciled). Rows on or before it are skipped so a real import never backfills.');
  process.exit(1);
}
if (reconciledThrough && !/^\d{4}-\d{2}-\d{2}$/.test(reconciledThrough)) {
  console.error(`ACTUAL_MAIL_RECONCILED_THROUGH must be YYYY-MM-DD, got "${reconciledThrough}"`);
  process.exit(1);
}
// A floor in the future skips EVERY row and reports success. The shape check above passes a
// fat-fingered year, loadRows counts the rows into `skipped`, and nothing surfaces that — so the
// budget quietly stops receiving money while the log line and the heartbeat both read healthy.
// The floor is hand-edited on every reconciliation, which is exactly when a typo happens.
//
// TODAY is refused too, and that is not pedantry: the floor is inclusive, so a floor of today
// discards the rest of today — and tomorrow's run skips those same rows again, because the floor
// has not moved and never will move backwards. They are lost permanently, counted only as
// `skipped`. config.env.example says "Bump it when you reconcile", and reconciling on the day you
// bump it is exactly what produces this.
const today = sgDay(new Date().toISOString());
if (reconciledThrough && reconciledThrough >= today) {
  console.error(`ACTUAL_MAIL_RECONCILED_THROUGH is "${reconciledThrough}", which is today `
    + `(${today}) or later. The floor is inclusive, so every row from that date on would be `
    + 'skipped as already reconciled — today\'s remaining rows permanently, since tomorrow\'s '
    + 'run skips them again. Set it to the last date you reconciled, which is yesterday at the '
    + 'newest.');
  process.exit(1);
}

// The day hand logging of Up stopped. An entry from before it must never be matched to an Up row, so
// Up rows are not loaded without it. Under run.sh it comes from config.env, as the extract's does.
const upStartDate = process.env.UP_START_DATE ?? '';
if (rows.some((r) => r.source === 'up')
  && (!/^\d{4}-\d{2}-\d{2}$/.test(upStartDate) || Number.isNaN(Date.parse(upStartDate)))) {
  console.error('UP_START_DATE is not set to a date (YYYY-MM-DD), and stdin carries Up rows. Set it to '
    + 'the date they were extracted with.');
  process.exit(1);
}

// A licence with no account behind it. `no-inbound-alert:<key>` only does anything when `<key>`
// is itself mapped: pairing resolves a payee-named account through the ordinary key first, so an
// orphan licence is INERT — transfers into that account quietly go back to being ordinary spends
// and the operator sees a healthy run that has simply stopped detecting them. Silent failure in a
// money path is the class of bug this tool exists to prevent, and nothing else reports it: the
// `needed` set below is built from row-derived keys and never walks the mapping.
//
// A warning, not a refusal. An inert licence loses a LINK, never money — both legs still import
// as ordinary transactions, and the far leg is one that was never going to be invented anyway.
// Exiting would stop a whole run of otherwise correct imports over a typo in an optional entry,
// which trades a real loss for a cosmetic one. It also runs before the completeness refusal
// below so one run reports every mapping problem at once, the same promise that check makes.
//
// The key's SHAPE is checked as well as its presence. `namedAccount` in src/load/transfers.js
// matches `a/c ending <four digits>` and can only ever hand back a four-digit group, so a licence
// over any other key — `no-inbound-alert:main`, say — is just as inert however well `main` itself
// is mapped, and a presence test alone waves it through. The truthiness test is left as it is on
// purpose: it mirrors `namedAccount`'s own `mapping[m[1]]` lookup, and making those two disagree
// is how this check starts reporting a problem the loader does not have.
const orphanLicences = Object.keys(mapping).filter((k) => {
  if (!k.startsWith(NO_INBOUND_ALERT)) return false;
  const key = k.slice(NO_INBOUND_ALERT.length);
  return !/^\d{4}$/.test(key) || !mapping[key];
});
if (orphanLicences.length) {
  // Same split as the missing-key check below: the shape of the problem on stderr, the keys
  // themselves on stdout, because a key here is an account's last four digits.
  console.error(`mapping.json has ${orphanLicences.length} "${NO_INBOUND_ALERT}" entry(ies) whose `
    + 'account key is not a four-digit key in the mapping. Each is inert, so transfers into that '
    + 'account are NOT being detected. The keys themselves are on stdout, on this host — they are account '
    + 'digits, so they are not put in this message.');
  local(`mapping.json has ${orphanLicences.length} inert ${NO_INBOUND_ALERT} entry(ies):`);
  for (const k of orphanLicences) local(`  ${k}`);
}

// Mapping faults that are refusals rather than warnings, collected so ONE run reports all of
// them. Three sequential exits broke the promise made above the missing-key check: an operator
// with two mistakes fixed one, waited an hour for the next run, and found the next. Each entry
// is [shape for stderr, keys for stdout] — the same channel split every mapping complaint makes,
// because a key can carry account digits and stderr becomes the Discord body.
//
// These refuse rather than warn because every one of them WRITES money that should not be
// written. An inert `no-inbound-alert:` licence loses a link and warns; an inert `untracked:`
// licence imports the row it was supposed to set aside, and converts it on the way in.
const faults = [];

// Every legal prefixed key shape, and the list is closed. A key like `untraked:wise-aud` is not
// a licence, so the ordinary `wise-aud` key beside it still resolves and the row is FX-converted
// into an account it does not belong in. There is no fuzzy match for a typo, but there does not
// need to be: four prefixes are legal and anything else is a mistake. Checked against the
// constants the loader itself honours, so this cannot drift from them.
const PREFIXES = ['pot:', NO_INBOUND_ALERT, UNTRACKED, UP_TRANSFER];
const badPrefix = Object.keys(mapping)
  .filter((k) => k.includes(':') && !PREFIXES.some((p) => k.startsWith(p)));
if (badPrefix.length) {
  faults.push([`${badPrefix.length} key(s) with an unrecognised prefix (legal: ${PREFIXES.join(' ')})`,
    badPrefix]);
}

// The one that makes `untracked:` mean what it says. While the ordinary key still resolves, the
// account is only untracked on the way IN: `namedAccount` in src/load/transfers.js looks a payee
// up through `mapping[<four digits>]` and never consults the licence, so the account remains a
// legal TARGET for a transfer leg invented from a payee — money written into an account the
// operator has declared outside the budget, and a doubled leg where its own row was imported
// under an earlier mapping. Refusing the coexistence closes pairing, licence targeting and the
// direct write at once, by making the account unresolvable, rather than patching three paths and
// hoping a fourth is not added. It is also what makes the docs' "removing it changes nothing"
// true by construction instead of by ordering.
const stillMapped = Object.keys(mapping)
  .filter((k) => k.startsWith(UNTRACKED) && mapping[k.slice(UNTRACKED.length)]);
if (stillMapped.length) {
  faults.push([`${stillMapped.length} untracked account(s) that are also mapped — remove the `
    + 'ordinary key, or the account can still be written to as a transfer target', stillMapped]);
}

// A pot target cannot be untracked: the licence matches a row's SOURCE account, so the key can
// never fire, and a pot move is two-sided anyway — excluding one side of it is a contradiction.
const untrackedNested = Object.keys(mapping)
  .filter((k) => k.startsWith(UNTRACKED) && k.slice(UNTRACKED.length).includes(':'));
if (untrackedNested.length) {
  faults.push([`${untrackedNested.length} ${UNTRACKED} key(s) over another prefixed key, which `
    + 'can never fire — a pot target cannot be untracked', untrackedNested]);
}

// An `untracked:` key names no account, so its value must be null. A stray id there is not
// merely untidy: `Object.values(mapping)` drives the dedupe read, and a non-null value makes the
// loader ask Actual for the transactions of an account that need not exist.
const untrackedWithValue = Object.keys(mapping)
  .filter((k) => k.startsWith(UNTRACKED) && mapping[k] !== null);
if (untrackedWithValue.length) {
  faults.push([`${untrackedWithValue.length} ${UNTRACKED} key(s) whose value must be null`,
    untrackedWithValue]);
}

// Empty text is contained in every description, so every bank transfer would match it. A key with no
// account would leave the move an ordinary row while looking configured.
const badUpTransfer = Object.keys(mapping)
  .filter((k) => k.startsWith(UP_TRANSFER) && (!k.slice(UP_TRANSFER.length).trim() || !mapping[k]));
if (badUpTransfer.length) {
  faults.push([`${badUpTransfer.length} ${UP_TRANSFER} key(s) with no text to match or no account`,
    badUpTransfer]);
}

if (faults.length) {
  console.error(`mapping.json has ${faults.length} fault(s) that stop the run: `
    + `${faults.map(([shape]) => shape).join('; ')}. The keys themselves are on stdout, on this `
    + 'host — they can carry account digits, so they are not put in this message.');
  for (const [shape, keys] of faults) {
    local(`mapping.json: ${shape}`);
    for (const k of keys) local(`  ${k}`);
  }
  process.exit(1);
}

// Positive confirmation that the mechanism is configured, and the only instrument that catches
// a typo in the KEY half. That one passes every refusal above — legal prefix, null value, no
// colon — and then matches nothing while the ordinary key it was meant to replace keeps
// importing. A count of zero beside the key is what makes it visible. Not a warning: a quiet
// week for one account is normal, and a warning that fires most runs teaches the operator to
// ignore the channel that carries real faults. Stdout, with every other mapping key, never the
// alert body — an account key can be four digits.
const untrackedKeys = Object.keys(mapping).filter((k) => k.startsWith(UNTRACKED));
if (untrackedKeys.length) {
  local(`${untrackedKeys.length} untracked source account(s) in force:`);
  for (const k of untrackedKeys) {
    const key = k.slice(UNTRACKED.length);
    const n = rows.filter((r) => r.account === key).length;
    local(`  ${key} (${n} row${n === 1 ? '' : 's'} this run)`);
  }
}

// Completeness check on the mapping, over the rows that will actually be written. Reporting
// every missing key at once beats discovering them one hard error at a time. inScope() lives in
// load.js so it cannot disagree with loadRows about which rows are in scope.
// splitUntracked first, so an account the operator deliberately kept out of the budget is not
// reported as a missing key and does not put its date on the FX list. Both checks below ask
// "what will actually be written", and an untracked row will not be — loadRows partitions the
// same way, from the same mapping, so the two cannot disagree about which rows those are.
const willImport = inScope(splitUntracked(rows, mapping).tracked, reconciledThrough);
// A pot transfer needs BOTH keys — the account it leaves and the pot it lands in — and
// loadRows throws on either. Substituting one for the other meant pot rows fell out of the
// "report every missing key at once" promise and failed one hard error at a time instead.
const needed = new Set(willImport.flatMap((r) => (
  r.type === 'pot_transfer' ? [r.account, `pot:${r.payee}`] : [r.account])));
const missing = [...needed].filter((k) => !mapping[k]);
if (missing.length) {
  // The keys ARE the data: an account key is the last four digits out of the alert email and a
  // pot key is the user's own pot name. They go to stdout (see `local` above), stderr gets the
  // shape of the problem. This failure is the ordinary first-week one — a new pot, an account
  // not yet mapped — so it is the leak that would actually happen.
  const pots = missing.filter((k) => k.startsWith('pot:')).length;
  console.error(`mapping.json is missing ${missing.length} key(s): ${missing.length - pots} `
    + `account(s), ${pots} pot(s). The keys themselves are on stdout, on this host — they are `
    + 'account digits and pot names, so they are not put in this message.');
  local(`mapping.json is missing ${missing.length} key(s):`);
  for (const k of missing) local(`  ${k}`);
  process.exit(1);
}

// Fetch a rate for every date carrying a row that is not in the base currency. If this throws,
// nothing is written — a foreign row is never imported without a rate. fxDatesFor() lives beside
// loadRows for the same reason inScope() does; the UTC-vs-Singapore-day disagreement it fixes is
// documented there. willImport, not rows, so a run whose only foreign rows are already reconciled
// does not need the rate service up at all.
const fxDates = fxDatesFor(willImport);
// A fraction, not a percentage, and bounded. The README documents 0.003 and glosses it as 0.3%,
// which is the phrasing that gets typed back as `0.3` — silently inflating every foreign
// transaction by 30% with nothing to fail. `0.3%` is worse: Number() gives NaN, which propagates
// to `amount: null` and a row Actual accepts.
const markup = process.env.FX_MARKUP ? Number(process.env.FX_MARKUP) : DEFAULT_MARKUP;
if (!Number.isFinite(markup) || markup < 0 || markup > 0.1) {
  console.error(`FX_MARKUP must be a fraction between 0 and 0.1 (0.003 is 0.3%), got `
    + `"${process.env.FX_MARKUP}"`);
  process.exit(1);
}
const rateMap = fxDates.length ? await fetchRates(fxDates) : new Map();
const rateLookup = makeRateLookup(rateMap, markup);

// A dry run opens a throwaway copy of the budget, as tend's does. The client syncs a cached budget
// when it opens it and again at shutdown, so a rehearsal over ACTUAL_DATA_DIR could upload changes
// an earlier run left pending there: the one run that must write nothing would write. A fresh
// directory has nothing pending, and its download is the live budget, so the dedupe still reads
// what the real run would. Removed on every exit, process.exit and an uncaught throw included.
const tempDir = dryRun ? mkdtempSync(join(tmpdir(), 'actual-mail-load-')) : null;
if (tempDir) {
  process.on('exit', () => {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort at exit */ }
  });
}

// Data directory and version lines: src/session.js.
const { dataDir, client, server } = await prepareSession(process.env, { dataDir: tempDir });

await api.init(initOptions(process.env, dataDir));

// Every transaction Actual accepted this run, filled by the recorder and by live adoptions below.
// A dry run never goes through the recorder, so this stays empty.
const written = [];

try {
  try {
    await api.downloadBudget(process.env.ACTUAL_SYNC_ID, downloadOptions(process.env));
  } catch (err) {
    if (isSchemaTooNew(err)) {
      console.error(schemaRefusal(client, server));
      // process.exit skips the outer finally, so shut down here. Nothing was written yet.
      await api.shutdown().catch(() => {});
      process.exit(1);
    }
    // Any other download error runs through the outer finally, whose shutdown is not suppressed.
    throw err;
  }

  // Actual links both sides of a transfer when the payee is the target account's transfer
  // payee, so pot moves need that lookup.
  const payees = await api.getPayees();
  const xferByAccount = new Map(payees.filter((p) => p.transfer_acct).map((p) => [p.transfer_acct, p.id]));
  const transferPayeeFor = (accountId) => {
    const id = xferByAccount.get(accountId);
    if (!id) throw new Error(`account ${accountId} has no transfer payee — is the id right?`);
    return id;
  };
  // A balance correction row has no imported_id, so adoption would take it for a hand entry.
  // Its payee, by id, is one way adoption knows it (src/load/adopt.js).
  const correctionPayees = new Set(payees.filter((p) => !p.transfer_acct
    && String(p.name ?? '').trim().toLowerCase() === ADJUST_PAYEE.toLowerCase()).map((p) => p.id));

  // The dry run goes through the same loadRows against the same live account, so its
  // already-present count is real; only the write is stubbed.
  // On stdout, not stderr: every one of these lines is an amount and a payee. Under run.sh a
  // dry run's stderr would be the body of a webhook alert.
  // A rehearsal must not delete. loadRows only relinks when the api can delete, so the sink
  // carries the method and reports instead of performing it — dropping the method would make a
  // dry run take a DIFFERENT code path from the real one, which is the failure a rehearsal
  // exists to rule out.
  const sink = { getTransactions: api.getTransactions,
    // Present but inert. The METHOD has to exist or loadRows takes the non-deleting branch and
    // the rehearsal proves nothing about the path the real run will take. Reporting is left to
    // onDelete below, so there is exactly one line per deletion and it is in the right tense.
    deleteTransaction: async () => {},
    // Inert, like the delete. The METHOD has to exist or loadRows skips the mirror-clearing pass
    // entirely and the rehearsal stops matching the real run.
    updateTransaction: async () => {},
    addTransactions: async (accountId, txns) => {
    for (const t of txns) {
      local(`DRY ${t.date} ${String(t.amount).padStart(9)}  ${accountId}  `
        + `${t.payee ? `[transfer ${t.payee}]` : t.payee_name}`);
    }
  } };

  // Every transfer names an amount and two accounts, so it goes to stdout. stderr becomes a
  // Discord webhook body under run.sh — see the note at the top of this file.
  const onTransfer = ({ date, amount, from, to }) =>
    local(`TRANSFER ${date} ${String(amount).padStart(9)}  ${from} -> ${to}`);

  // A delete is the one destructive thing this tool does, so every one of them is named on
  // stdout. Not stderr: a transaction id is budget data and stderr becomes the Discord body.
  const onDelete = ({ txnId, accountId }) =>
    local(`${dryRun ? 'WOULD DELETE' : 'DELETED'} ${txnId} in ${accountId}`
      + '  (stale leg, replaced by a transfer)');

  // An adoption edits a transaction the human typed, so every one is named, on stdout for the same
  // reason a delete is: an amount and a transaction id are budget data. No WROTE line follows it,
  // deliberately: the manifest feeds actual-mail-undo, and undoing an adoption by deleting the
  // row would delete the human's own entry.
  // A live adoption has stamped the bank row onto the budget, so it joins `written` for the sink:
  // the money is the same bank movement whether it arrived as a new row or claimed a hand entry.
  const onAdopt = ({ txn, hand, accountId }) => {
    local(`${dryRun ? 'WOULD ADOPT' : 'ADOPTED'} ${txn.date} ${txn.amount} ${accountId} ${hand.id}`);
    if (!dryRun) written.push(txn);
  };

  // An Up row that may be a move between your own accounts, imported as ordinary. Named so the text
  // for an `up-transfer:` key can be read off it.
  const onPlainMove = ({ date, amount, payee }) =>
    local(`UP ORDINARY ${date} ${String(amount).padStart(9)}  ${payee}`);

  // A transfer entered by hand that an Up move was matched to. Both days are named, because a match
  // can be up to a week apart. No WROTE line, for the reason given at onAdopt.
  const onAdoptMove = ({ date, amount, from, to, hand }) =>
    local(`${dryRun ? 'WOULD ADOPT' : 'ADOPTED'} MOVE ${date} ${String(amount).padStart(9)}  ${from} -> ${to}  `
      + `${hand.id}, entered as ${hand.date}`);

  // An Up move left alone because the budget holds something only a person can judge.
  const MOVE_PROBLEM = {
    unlinked: 'UP MOVE NOT LINKED', // its row is there as an ordinary transaction
    mismatch: 'UP MOVE LINKED DIFFERENTLY', // linked, but to another account or for another amount
    several: 'UP MOVE UNCLEAR', // more than one hand-entered transfer could be it
  };
  const onMoveProblem = ({ reason, ids, date, amount, payee }) =>
    local(`${MOVE_PROBLEM[reason]} ${date} ${String(amount).padStart(9)}  ${payee}  ${ids.join(' ')}`);

  // For the rehearsal only: transfers entered by hand in the week before the start date that equal a
  // move in this run. Never matched, so nothing depends on this being read.
  const onOldHand = ({ hand, from, to }) => {
    if (dryRun) local(`UP HAND ENTRY BEFORE START ${hand.date} ${String(hand.amount).padStart(9)}  ${from} -> ${to}  ${hand.id}`);
  };

  // Records every transaction this run actually wrote, as `WROTE <date> <imported_id>` on stdout,
  // after Actual accepted it. run.sh saves those lines as this run's manifest, the only safe input
  // to actual-mail-undo: the archive also holds rows earlier runs wrote. An imported_id is a hash,
  // not budget data. Every other method is the real api, so the write path is unchanged.
  const recorder = { ...api,
    addTransactions: async (accountId, txns, opts) => {
      const result = await api.addTransactions(accountId, txns, opts);
      for (const t of txns) if (t.imported_id) local(`WROTE ${t.date} ${t.imported_id}`);
      written.push(...txns);
      return result;
    } };

  const { imported, converted, skipped, alreadyPresent, untracked,
          transfers, transfersAlreadySeparate, transfersRelinked, mirrorsCleared,
          ambiguous, adopted, adoptAmbiguous, withinAccount, plainMoves, moveProblems } = await loadRows(
    rows, mapping, dryRun ? sink : recorder, rateLookup,
    { reconciledThrough, transferPayeeFor, onTransfer, onDelete, onAdopt, onPlainMove,
      onAdoptMove, onMoveProblem, onOldHand, upStartDate, correctionPayees });

  const tail = `${converted ? `, ${converted} FX-estimated` : ''}`
    + `${skipped ? `, ${skipped} skipped as reconciled` : ''}`
    // Set aside because their source account is outside the budget, NOT converted into it.
    // Counted rather than merely absent: a row that vanishes with nothing said is the quiet
    // loss this loader exists to prevent, and the count is what makes a mis-typed
    // `untracked:` key visible as rows going missing instead of as silence.
    + `${untracked ? `, ${untracked} untracked` : ''}`
    + `${alreadyPresent ? `, ${alreadyPresent} already present` : ''}`
    // A hand entry the bank row was stamped onto rather than written beside. Not in `imported`:
    // nothing new was written, an existing transaction was claimed.
    + `${adopted ? `, ${adopted} adopted` : ''}`
    + `${transfers ? `, ${transfers} transfer(s)` : ''}`
    // Rows that may be moves between your own accounts, with nothing in the mapping to say so.
    + `${plainMoves ? `, ${plainMoves} Up move(s) imported as ordinary` : ''}`
    // Halves of a move between two Up accounts that share one Actual account. Not written.
    + `${withinAccount ? `, ${withinAccount} within one account` : ''}`
    // A relink DELETED a transaction that was already in the budget, which is the only
    // destructive thing this tool does. It gets its own count rather than hiding inside
    // the transfer count, because "2 transfers" and "2 transfers, one of which replaced a
    // row already in your budget" are different facts. (A categorised or noted row is never
    // the one replaced: loadRows refuses that relink and leaves the pair unlinked.)
    + `${transfersRelinked ? `, ${transfersRelinked} transfer(s) relinked` : ''}`
    // Actual makes the counterpart leg unchecked. Counted rather than silent, because a
    // number that stays non-zero forever would mean the clearing pass is not sticking.
    + `${mirrorsCleared ? `, ${mirrorsCleared} mirror(s) cleared` : ''}`
    // At least one leg was already in the budget — an ordinary transaction, a transfer leg
    // written under an older mapping, or a row in another account — so the pair was refused
    // rather than linked — linking would mean editing a transaction already there. The
    // other leg, if it was new, IS written and counted in `imported`. Not "already imported
    // separately": that wording says both legs are present, which was the reading that hid a
    // dropped leg for a whole release.
    + `${transfersAlreadySeparate ? `, ${transfersAlreadySeparate} transfer(s) left unlinked` : ''}`
    // Same amount, same window, more than one candidate. Left as ordinary transactions
    // rather than guessed at.
    + `${ambiguous ? `, ${ambiguous} ambiguous, left unpaired` : ''}`;
  // Sync BEFORE claiming the import happened. api.shutdown() does sync, but wrapped in its own
  // `catch {}` — so a down server, an expired password or a rejected sync gave a success message,
  // exit 0 and a healthy heartbeat over an empty budget. Worse on the next run: the dedupe reads
  // the LOCAL cache, which does hold the rows, so it reports them already present and the "all
  // good" signal becomes permanent. Here the failure is loud and the success line is earned.
  // `|| transfersRelinked`: a relink DELETED a row, and a deletion left unsynced sits in the
  // local cache that the next run's dedupe reads, so the run after it reports healthy over a
  // budget the server never saw. Same reasoning as the gate inside loadRows' catch.
  // `|| adopted`: an adoption is an update, and the same unsynced-cache reasoning applies to it.
  if (!dryRun && (imported > 0 || transfersRelinked > 0 || adopted > 0)) await api.sync();
  // A count only: a `notice: ` line is meant for the alert channel, and which rows and which
  // amounts they carry are budget data. Each one is still on stdout, as its DRY or WROTE line.
  // "Ambiguously" covers both directions: one row against two hand entries, and two rows
  // against one.
  if (moveProblems) console.error(`notice: ${moveProblems} Up move(s) need a look, listed on the host`);
  if (adoptAmbiguous) {
    console.error(`notice: ${adoptAmbiguous} incoming row(s) matched hand entries ambiguously, `
      + `${dryRun ? 'would be written' : 'written'} as new`);
  }
  console.error(dryRun
    ? `dry run: ${imported} row(s) would be written${tail}, nothing written`
    : `imported ${imported} row(s)${tail}`);
} catch (err) {
  // A load can fail after Actual accepted part of it: one account written before the next threw,
  // or every write done and the final sync refused. The next run's dedupe will call those rows
  // already present and never hand them back, so they are queued for the sink here, without a
  // request and without a log line, and the next run that loads cleanly delivers them. Then the
  // same error goes on, so the exit code and the logs are the load failure's alone.
  if (!dryRun && process.env.SINK_URL) {
    try {
      holdSink(rowsToSend(rows, written, mapping), { dir: dataDir, url: process.env.SINK_URL });
    } catch { /* the load's own error is the one to report */ }
  }
  throw err;
} finally {
  await api.shutdown();
}

// After the finally, so it runs only when the load succeeded and synced, and only on a live run
// with the sink configured. It runs even when nothing new was written, because that is when a
// batch an earlier run failed to deliver, or a failed load queued above, gets its retry. It never throws and leaves the exit code
// alone: the budget already holds these rows, and a feed that is down must not turn a good import
// into an alert.
if (!dryRun && process.env.SINK_URL) {
  await flushSink(rowsToSend(rows, written, mapping), {
    dir: dataDir, url: process.env.SINK_URL, token: process.env.SINK_TOKEN,
    accessId: process.env.SINK_ACCESS_ID, accessSecret: process.env.SINK_ACCESS_SECRET,
  });
}
