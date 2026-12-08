// Proves recordWrite and planApply (#10) against the real Actual client on a throwaway LOCAL
// budget (no serverURL, nothing syncs anywhere). The unit tests rest on a fake api; this checks
// the three facts they assume: a write is visible to the next read, a transfer's mirror leg links
// back to the written leg, and deleting one leg deletes both.
//
//   node scripts/verify-undo-scratch.js
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as api from '@actual-app/api';
import { recordWrite, planApply } from '../src/load/undo.js';

const dataDir = fileURLToPath(new URL('../.scratch-undo-cache', import.meta.url));
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });
await api.init({ dataDir });
try {
  let main; let pot;
  await api.runImport('actual-mail-undo-scratch', async () => {
    main = await api.createAccount({ name: 'Main', offBudget: false }, 0);
    pot = await api.createAccount({ name: 'Pot', offBudget: false }, 0);
  });
  const payees = await api.getPayees();
  const xferPot = payees.find((p) => p.transfer_acct === pot).id;
  const accountForPayee = (p) => (p === xferPot ? pot : null);
  const day = '2026-11-26';
  const all = async () => [...await api.getTransactions(main, '2026-11-01', '2026-11-30'),
    ...await api.getTransactions(pot, '2026-11-01', '2026-11-30')];

  // Earlier rows: one under the imported_id the run will reuse, one ordinary.
  await api.addTransactions(main, [
    { date: day, amount: -100, payee_name: 'Earlier copy', imported_id: 'a1' },
    { date: day, amount: -700, payee_name: 'Untouched', imported_id: 'z9' },
  ]);
  const before = new Set((await all()).map((t) => t.id));

  const { lines } = await recordWrite(api, main, [
    { date: day, amount: -100, payee_name: 'Shop', imported_id: 'a1' },
    { date: day, amount: -500, payee: xferPot, imported_id: 'b2+c3' },
  ], { runTransfers: true }, { accountForPayee });
  console.log('recorded', JSON.stringify(lines));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].txnId && !before.has(lines[0].txnId), 'the new a1 row, not the earlier copy');
  assert.ok(lines[1].txnId && lines[1].mirrorId, 'transfer recorded with its mirror');

  const plan = planApply(lines, await all());
  assert.deepEqual(plan.remove.map((t) => t.id).sort(), [lines[0].txnId, lines[1].txnId].sort());
  for (const t of plan.remove) await api.deleteTransaction(t.id);

  const left = await all();
  const ids = new Set(left.map((t) => t.id));
  assert.ok(!ids.has(lines[0].txnId) && !ids.has(lines[1].txnId), 'written rows gone');
  assert.ok(!ids.has(lines[1].mirrorId), 'the mirror went with its leg');
  assert.deepEqual(left.map((t) => t.amount).sort((x, y) => x - y), [-700, -100], 'earlier rows untouched');

  // A later run re-imports a1: a new Actual id, so the old manifest reaches nothing.
  await api.addTransactions(main, [{ date: day, amount: -100, payee_name: 'Shop', imported_id: 'a1' }]);
  const again = planApply(lines, await all());
  assert.equal(again.remove.length, 0);
  console.log('ok: recorded ids, deleted both transfer legs, kept earlier rows, old manifest inert after re-import');
} finally {
  await api.shutdown();
  rmSync(dataDir, { recursive: true, force: true });
}
