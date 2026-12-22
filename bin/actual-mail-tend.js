#!/usr/bin/env node
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';
import { sgDay } from '../src/load/load.js';
import { readMapping, missingCredential, prepareSession, initOptions, downloadOptions,
  isSchemaTooNew, schemaRefusal } from '../src/session.js';
import { claimPass, refundPass, countLine, WINDOW_DAYS } from '../src/tend/tend.js';
import { balancePass } from '../src/tend/wise-balance.js';

const USAGE = `actual-mail-tend - file what is already in Actual Budget

Usage: actual-mail-tend [--balance]

Reads the last ${WINDOW_DAYS} days of every mapped account. First it splits each claim payout (a
positive, uncategorised credit from ACTUAL_MAIL_CLAIM_PAYER) into the open claims it repays: spends
whose notes carry CLM<number>, optionally "claimed <amount>" (1,250.00, 1250, 26.5), and not
"paid". It splits only when exactly one set of open claims sums to the payout to the cent, then
appends "paid <payout date>" to each claim's notes. A credit with no open claim dated on or before
it is ordinary pay (the same payer pays the salary) and is left silently. Any other payout (no
fit, several, claims falling short, a "claimed" figure it cannot read) is left with a notice. A
claim a split already repaid (tend's own, or a payer credit split by hand whose line names
CLM<number> in any words) whose "paid" note is missing gets the note (CLAIM MARKED). Then, for
each refund (a positive, uncategorised import), it gives it the category of the latest earlier
purchase from the same payee on the same account, noting "Refund offset". A purchase not yet
categorised leaves the refund for a later run. Nothing reconciled, or on or before
ACTUAL_MAIL_RECONCILED_THROUGH, is changed, and nothing is deleted.

Same environment as actual-mail-load: ACTUAL_SERVER_URL, ACTUAL_PASSWORD, ACTUAL_SYNC_ID,
ACTUAL_BUDGET_PASSWORD, ACTUAL_MAIL_MAPPING, ACTUAL_DATA_DIR, ACTUAL_MAIL_RECONCILED_THROUGH,
ACTUAL_MAIL_DRY_RUN=1 (report every change as WOULD ..., write nothing). Also:

  ACTUAL_MAIL_CLAIM_PAYER      the payer whose credits are claim payouts, never filed as refunds;
                               unset, the claims pass is skipped
  ACTUAL_MAIL_CLAIMS_CATEGORY  the category name for a claim's gap line (claimed vs spent) and for
                               a claim whose spend has no category; unset or naming no single
                               category, a payout that needs one is left with a notice

--balance (the sweep's) last compares Actual's balance of the account mapped to "wise-sgd" with
ACTUAL_MAIL_WISE_BALANCE_CENTS, the SGD end balance of the Wise statement the sweep's extract read
(completed entries only), which run.sh passes on. tend never calls Wise. It only reads, and never
writes a correction. Equal: wise ok. Any gap: a notice, the figures on stdout as WISE OFF, and every
entry of the last ${WINDOW_DAYS} days on that account with no imported_id, except the lines inside a
split, listed on stdout as UNIMPORTED (wise off). No figure (the extract's Wise source failed) or
no "wise-sgd" in the mapping: a notice and wise unknown, never a failed run. Without --balance: wise skipped.

stdout: one CLAIM SPLIT (WOULD SPLIT), CLAIM MARKED (WOULD MARK) or REFUND (WOULD FILE) line per
  change, and the balance check's WISE OFF and UNIMPORTED lines. stderr: counts and "notice: ..."
  lines only, last line
  tend: R refund(s), C claim(s) split, A notice(s), wise <ok|off|unknown|skipped>
  where C counts payouts split plus "paid" notes repaired.
Exit 0 unless Actual itself fails.
`;
if (process.argv.includes('--help')) { process.stdout.write(USAGE); process.exit(0); }

// Values on stdout only, as in the loader: stderr can end up in an alert body. writeFileSync on
// fd 1 because process.exit() truncates an asynchronous stdout pipe.
const local = (line) => writeFileSync(1, `${line}\n`);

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
const today = sgDay(new Date().toISOString());

// The floor is what keeps tend off settled history, so a real run needs it, as a real import
// does. A floor in the future would quietly stop every pass while the run reads healthy.
const floor = process.env.ACTUAL_MAIL_RECONCILED_THROUGH || null;
if (!dryRun && !floor) {
  console.error('ACTUAL_MAIL_RECONCILED_THROUGH is not set (YYYY-MM-DD, the last date you '
    + 'reconciled). Nothing on or before it is changed.');
  process.exit(1);
}
if (floor && !/^\d{4}-\d{2}-\d{2}$/.test(floor)) {
  console.error(`ACTUAL_MAIL_RECONCILED_THROUGH must be YYYY-MM-DD, got "${floor}"`);
  process.exit(1);
}
if (floor && floor > today) {
  console.error(`ACTUAL_MAIL_RECONCILED_THROUGH is "${floor}", after today (${today}), so `
    + 'nothing could ever be tended. Set it to the last date you reconciled.');
  process.exit(1);
}

const claimPayer = process.env.ACTUAL_MAIL_CLAIM_PAYER?.trim() || null;
const claimsCategoryName = process.env.ACTUAL_MAIL_CLAIMS_CATEGORY?.trim() || null;
const checkBalance = process.argv.includes('--balance');
// The extract's figure, in whole cents. Anything else is no figure: the check is then not made.
const wiseFigure = process.env.ACTUAL_MAIL_WISE_BALANCE_CENTS?.trim() ?? '';
const wiseCents = /^-?\d+$/.test(wiseFigure) ? Number(wiseFigure) : null;
// The Actual side of the balance check. A string only: `untracked:wise-sgd` leaves the key absent.
const wiseAccount = typeof mapping['wise-sgd'] === 'string' ? mapping['wise-sgd'] : null;
// `untracked:` keys are null; every other value is an account tend may read.
const accounts = [...new Set(Object.values(mapping).filter(Boolean))];

const dayOffset = (ymd, days) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 864e5)
  .toISOString().slice(0, 10);

// An Actual call that failed, named by the step it was. The client's own message can carry the
// sync id or other budget data, and stderr becomes an alert body, so the message goes to stdout
// and stderr gets only the step.
class StepError extends Error {
  constructor(step, cause) {
    super(cause?.message ?? String(cause));
    this.step = step;
  }
}
const step = async (name, fn) => {
  try { return await fn(); } catch (err) { throw new StepError(name, err); }
};

// The passes see the api through this, so a failed write is named like any other step.
const guarded = {
  updateTransaction: (...args) => step('write a change', () => api.updateTransaction(...args)),
  getAccountBalance: (...args) => step('read the Wise account balance', () => api.getAccountBalance(...args)),
};

// A dry run opens a throwaway copy of the budget. The client syncs a cached budget when it opens
// it and again at shutdown, so a dry run over ACTUAL_DATA_DIR could upload changes an earlier run
// left pending there. A fresh directory has nothing pending. Removed on every exit path below.
const tempDir = dryRun ? mkdtempSync(join(tmpdir(), 'actual-mail-tend-')) : null;

async function main() {
  // The loader prints the version lines every hour; tend does not repeat them, so run.sh raises
  // a drift alert once.
  const { dataDir, client, server } = await prepareSession(process.env,
    { dataDir: tempDir, versionLines: false });
  await step('start the Actual client', () => api.init(initOptions(process.env, dataDir)));

  let failed = false;
  try {
    try {
      await api.downloadBudget(process.env.ACTUAL_SYNC_ID, downloadOptions(process.env));
    } catch (err) {
      if (isSchemaTooNew(err)) { console.error(schemaRefusal(client, server)); return 1; }
      throw new StepError('download the budget', err);
    }

    // Twice the window: a refund up to WINDOW_DAYS old is matched to a purchase up to
    // WINDOW_DAYS before it, so the purchase side reaches further back than the refund side.
    const start = dayOffset(today, -2 * WINDOW_DAYS);
    // Actual returns the payee as an id. The name is what a hand-entered purchase carries, so it
    // is resolved here and the rule sees both spellings.
    const payees = await step('read the payees', () => api.getPayees());
    const payeeNames = new Map(payees.map((p) => [p.id, p.name]));
    const txns = [];
    for (const accountId of accounts) {
      const rows = await step('read the transactions', () => api.getTransactions(accountId, start, today));
      for (const t of rows) txns.push({ ...t, payee_name: t.payee_name ?? payeeNames.get(t.payee) ?? null });
    }

    // A category setting by name, matched case-blind to exactly one category, or null. The
    // categories are read once, and only when a setting needs them.
    let categories = null;
    const categoryNamed = async (name) => {
      categories ??= await step('read the categories', () => api.getCategories());
      const named = categories.filter((c) => c.name?.trim().toLowerCase() === name.toLowerCase());
      return named.length === 1 ? named[0].id : null;
    };
    // Unset, or naming none or several, the claims category stays null, and a payout that needs
    // it is left with a notice rather than split with an uncategorised line.
    const claimsCategory = claimPayer && claimsCategoryName ? await categoryNamed(claimsCategoryName) : null;

    const ctx = { dryRun, floor, today, claimPayer, claimsCategory, local,
      notice: (line) => console.error(line) };
    // Claims first, so a payout is split before the refund pass could see it. (The refund pass
    // also refuses any credit from the claim payer, so this order is belt and braces.)
    const claims = await claimPass(txns, guarded, ctx);
    const refunds = await refundPass(txns, guarded, ctx);

    // Last, so it sees the budget the passes above leave (they move categories, never amounts).
    // It only reads. No Wise figure comes back as 'unknown' rather than thrown; an Actual failure
    // still throws.
    let wise = { state: 'skipped', notices: 0 };
    if (checkBalance) wise = await balancePass(txns, guarded, { ...ctx, accountId: wiseAccount, wiseCents });

    // Sync before claiming the change happened, as the loader does: shutdown's own sync swallows
    // its failure, which would report a filing the server never saw.
    if (claims.changed + refunds.changed > 0) await step('sync the budget', () => api.sync());
    // A repaired marker completes a split whose run failed before its count line, so it counts
    // as claim work here rather than widening the line run.sh parses.
    console.error(countLine({ refunds: refunds.refunds, claims: claims.claims + claims.marked,
      notices: claims.notices + wise.notices, wise: wise.state }));
    return 0;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    // A shutdown failure after a failed step must not hide the step that failed.
    try {
      await api.shutdown();
    } catch (err) {
      if (!failed) throw new StepError('shut down the Actual client', err);
      local(`shut down the Actual client: ${err?.message ?? err}`);
    }
  }
}

let code = 1;
try {
  code = await main();
} catch (err) {
  // Anything else is a fault in tend itself. Its message is unvetted too, so it goes the same way.
  const what = err instanceof StepError ? err.step : 'finish';
  console.error(`actual-mail: tend could not ${what}, the detail is on stdout`);
  local(`${what}: ${err instanceof StepError ? err.message : (err?.stack ?? err)}`);
} finally {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
}
process.exit(code);
