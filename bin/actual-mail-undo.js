#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as api from '@actual-app/api';
import { parseManifest, matchUndo, undoWindow } from '../src/load/undo.js';

const USAGE = `actual-mail-undo - list what one loader run wrote, to remove it by hand

Usage: actual-mail-undo < runs/written/<run>.ids

Reads a manifest run.sh saved for one loader run (one "<date> <imported_id>" line per
transaction written), finds those transactions in the budget and lists each on stdout:
  OPEN   not reconciled, past ACTUAL_MAIL_RECONCILED_THROUGH, and any transfer's other leg too
  CHECK  reconciled, on or before the floor, a split, or a transfer whose other leg is settled
         or was not found. Deleting one leg of a transfer in Actual deletes both.

It never deletes. Review it, then delete in Actual. Deleting from here was built and then
withdrawn: an imported_id cannot prove WHICH run made a transaction (a later run re-imports the
same id after a deletion, and Actual can merge a transfer's mirror with an earlier import), so a
manifest is evidence for a person, not a licence for a script.

Not listed: a stale leg the run deleted to relink a transfer. A later run re-imports deleted rows
if they are still inside its window, so raise ACTUAL_MAIL_RECONCILED_THROUGH past them first if
they should stay out.

Same environment as actual-mail-load: ACTUAL_SERVER_URL, ACTUAL_PASSWORD, ACTUAL_SYNC_ID,
ACTUAL_BUDGET_PASSWORD, ACTUAL_MAIL_MAPPING, ACTUAL_DATA_DIR, ACTUAL_MAIL_RECONCILED_THROUGH.
`;
if (process.argv.includes('--help')) { process.stdout.write(USAGE); process.exit(0); }
if (process.argv.includes('--apply')) {
  console.error('actual-mail: --apply was withdrawn. This command only lists; delete in Actual. See --help.');
  process.exit(1);
}

// Values on stdout only, as in the loader: stderr can end up in an alert body.
const local = (line) => writeFileSync(1, `${line}\n`);

let entries;
try {
  entries = parseManifest(readFileSync(0, 'utf8'));
} catch (e) {
  console.error(`actual-mail: ${e.message}`);
  process.exit(1);
}
const window = undoWindow(entries);
if (!window) { console.error('nothing in the manifest, nothing to list'); process.exit(0); }

for (const key of ['ACTUAL_SERVER_URL', 'ACTUAL_PASSWORD', 'ACTUAL_SYNC_ID', 'ACTUAL_MAIL_MAPPING']) {
  if (!process.env[key]) { console.error(`${key} is not set`); process.exit(1); }
}
const floor = process.env.ACTUAL_MAIL_RECONCILED_THROUGH || null;
const mapping = JSON.parse(readFileSync(process.env.ACTUAL_MAIL_MAPPING, 'utf8'));
const accounts = new Set(Object.values(mapping).filter(Boolean));

const dataDir = process.env.ACTUAL_DATA_DIR
  ?? fileURLToPath(new URL('../.actual-cache', import.meta.url));
mkdirSync(dataDir, { recursive: true });
await api.init({ dataDir, serverURL: process.env.ACTUAL_SERVER_URL, password: process.env.ACTUAL_PASSWORD });

try {
  await api.downloadBudget(process.env.ACTUAL_SYNC_ID, { password: process.env.ACTUAL_BUDGET_PASSWORD });
  const txns = new Map();
  for (const accountId of accounts) {
    for (const t of await api.getTransactions(accountId, window[0], window[1])) txns.set(t.id, t);
  }
  const { remove, kept } = matchUndo(entries, [...txns.values()], { floor });
  const show = (t) => `${t.date} ${String(t.amount).padStart(9)}  ${t.account}  ${t.payee_name ?? t.payee ?? ''}  ${t.id}`;
  for (const t of remove) local(`OPEN   ${show(t)}`);
  for (const { t, why } of kept) local(`CHECK  ${show(t)}  (${why})`);
  const missing = entries.length - remove.length - kept.length;
  console.error(`${entries.length} written: ${remove.length} open, ${kept.length} to check, `
    + `${missing} no longer in the budget. Nothing was deleted.`);
} finally {
  await api.shutdown();
}
