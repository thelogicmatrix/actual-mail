#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as api from '@actual-app/api';
import { parseManifest, matchUndo, undoWindow, planApply } from '../src/load/undo.js';

const USAGE = `actual-mail-undo - remove what one loader run wrote

Usage: actual-mail-undo [--apply] < runs/written/<run>.ids

Reads a manifest run.sh saved for one loader run, finds those transactions in the budget and
lists each on stdout:
  DELETE  the row this run created, by its Actual id, still as written and unsettled. With a
          transfer, the other leg is the one Actual created with it in the same write.
  CHECK   kept: reconciled, on or before ACTUAL_MAIL_RECONCILED_THROUGH, its imported id changed,
          a split with a transfer part, or a transfer linked to a row this run did not create.
  OPEN    a line with no Actual id (manifests before 2026-12-08, or a write the loader could
          not pin down). Matched by imported_id only, so it is never deleted from here. Delete
          it in Actual if it is right.

--apply deletes the DELETE rows, then syncs. One leg of each transfer is deleted and Actual
removes the other. The Actual id is what makes this safe where an imported_id is not: a later
run that re-imports the same row gives it a new id, so re-applying an old manifest finds nothing.

Not covered: a stale leg the run deleted to relink a transfer, and a hand entry it adopted (the
entry is yours, so it is never deleted). A later run re-imports deleted rows still inside its
window, so raise ACTUAL_MAIL_RECONCILED_THROUGH past them first if they should stay out.

Same environment as actual-mail-load: ACTUAL_SERVER_URL, ACTUAL_PASSWORD, ACTUAL_SYNC_ID,
ACTUAL_BUDGET_PASSWORD, ACTUAL_MAIL_MAPPING, ACTUAL_DATA_DIR, ACTUAL_MAIL_RECONCILED_THROUGH.
`;
if (process.argv.includes('--help')) { process.stdout.write(USAGE); process.exit(0); }
const apply = process.argv.includes('--apply');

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

let failed = false;
try {
  await api.downloadBudget(process.env.ACTUAL_SYNC_ID, { password: process.env.ACTUAL_BUDGET_PASSWORD });
  const txns = new Map();
  for (const accountId of accounts) {
    for (const t of await api.getTransactions(accountId, window[0], window[1])) txns.set(t.id, t);
  }
  const all = [...txns.values()];
  const plan = planApply(entries, all, { floor });
  // Lines with no Actual id keep the old imported_id listing, for a person to act on.
  const { remove: open, kept: unsure } = matchUndo(entries.filter((e) => !e.txnId), all, { floor });
  const show = (t) => `${t.date} ${String(t.amount).padStart(9)}  ${t.account}  ${t.payee_name ?? t.payee ?? ''}  ${t.id}`;
  let deleted = 0;
  for (const t of plan.remove) {
    if (apply) {
      await api.deleteTransaction(t.id);
      deleted += 1;
      local(`DELETED ${show(t)}`);
    } else local(`DELETE  ${show(t)}`);
  }
  for (const { t, why } of [...plan.kept, ...unsure]) local(`CHECK   ${show(t)}  (${why})`);
  for (const t of open) local(`OPEN    ${show(t)}  (no Actual id recorded, delete by hand if right)`);
  // Sync before claiming anything, as the loader does: shutdown's own sync swallows its errors, so
  // a deletion that never reached the server would otherwise be reported as done.
  if (deleted) await api.sync();
  console.error(`${entries.length} written: ${apply ? `${deleted} deleted` : `${plan.remove.length} to delete`}, `
    + `${plan.kept.length + unsure.length} to check, ${open.length} open by hand, `
    + `${plan.gone} no longer in the budget.${apply ? '' : ' Nothing was deleted (pass --apply).'}`);
} catch (e) {
  failed = true;
  console.error(`actual-mail: ${e.message}${apply ? ' Some deletions may have applied: run again without --apply to see what is left.' : ''}`);
} finally {
  await api.shutdown();
}
if (failed) process.exit(1);
