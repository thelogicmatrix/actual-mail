// Proves how tend can split an existing transaction, against the real Actual library and a throwaway
// budget, never a budget in use. The claims pass (src/tend/claims.js) writes its split the way this script shows works.
//
// Creates a throwaway LOCAL budget (no serverURL, so nothing syncs anywhere), adds two plain
// transactions of 1000, and splits each into 600 + 400 by one of the two candidate methods:
//   A. api.updateTransaction(id, { subtransactions: [...] })
//   B. api.internal.send('transactions-batch-update', { updated: [parent], added: [children] })
// then reads each back with getTransactions and reports whether it became one parent with two
// children summing to 1000. Both run every time, so the output is evidence for each.
//
//   node scripts/verify-split.js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';

const dataDir = mkdtempSync(join(tmpdir(), 'actual-mail-split-'));
const DATE = '2026-01-15';

function describe(label, rows, id) {
  const parent = rows.find((t) => t.id === id);
  const kids = parent?.subtransactions ?? rows.filter((t) => t.parent_id === id);
  const sum = kids.reduce((s, k) => s + k.amount, 0);
  const ok = Boolean(parent?.is_parent) && kids.length === 2 && sum === 1000
    && kids.every((k) => k.category);
  console.log(`${label}: ${ok ? 'WORKS' : 'FAILS'}`);
  console.log(`  parent is_parent=${parent?.is_parent} amount=${parent?.amount} `
    + `category=${parent?.category ?? null} notes=${JSON.stringify(parent?.notes ?? null)}`);
  for (const k of kids) {
    console.log(`  child amount=${k.amount} is_child=${k.is_child} parent_id matches=${k.parent_id === id} `
      + `category set=${Boolean(k.category)} notes=${JSON.stringify(k.notes ?? null)}`);
  }
  console.log(`  top-level rows: ${rows.length} (children nested, not listed: ${!rows.some((t) => t.is_child)})`);
  return ok;
}

await api.init({ dataDir });          // local only: no serverURL, no password, no sync
try {
  let spikeAcct;
  let category;
  await api.runImport('actual-mail-split-spike', async () => {
    spikeAcct = await api.createAccount({ name: 'Spike', offBudget: false }, 0);
    const group = await api.createCategoryGroup({ name: 'Spike group' });
    category = await api.createCategory({ name: 'Spike category', group_id: group });
    await api.addTransactions(spikeAcct, [
      { date: DATE, amount: 1000, imported_id: 'spike-a', notes: 'method A' },
      { date: DATE, amount: 1000, imported_id: 'spike-b', notes: 'method B' },
    ]);
  });
  // runImport closes the budget it built; open it again for ordinary (non-import) writes, which is
  // the mode tend runs in.
  const budgets = await api.getBudgets();
  const local = budgets.find((b) => b.name === 'actual-mail-split-spike') ?? budgets[0];
  await api.loadBudget(local.id);

  const read = () => api.getTransactions(spikeAcct, '2000-01-01', '2100-01-01');
  const before = await read();
  const idA = before.find((t) => t.imported_id === 'spike-a').id;
  const idB = before.find((t) => t.imported_id === 'spike-b').id;

  let a = false;
  try {
    await api.updateTransaction(idA, { subtransactions: [
      { amount: 600, category, notes: 'child one' },
      { amount: 400, category, notes: 'child two' },
    ] });
    a = describe('A updateTransaction subtransactions', await read(), idA);
  } catch (err) {
    console.log(`A updateTransaction subtransactions: THREW ${err?.message ?? err}`);
  }

  let b = false;
  try {
    const kid = (amount, notes) => ({ id: crypto.randomUUID(), parent_id: idB, is_child: true,
      account: spikeAcct, date: DATE, amount, category, notes });
    await api.internal.send('transactions-batch-update', {
      updated: [{ id: idB, is_parent: true }],
      added: [kid(600, 'child one'), kid(400, 'child two')],
    });
    b = describe('B transactions-batch-update', await read(), idB);
  } catch (err) {
    console.log(`B transactions-batch-update: THREW ${err?.message ?? err}`);
  }

  // The claimed spend's notes get `paid <date>`; that is a plain updateTransaction on notes,
  // checked here so the whole write the pass does has run against the real library once.
  await api.updateTransaction(idA, { notes: 'method A; paid 2026-01-20' });
  const after = (await read()).find((t) => t.id === idA);
  console.log(`notes on a split parent update: ${JSON.stringify(after.notes)}, `
    + `still split=${after.is_parent && after.subtransactions?.length === 2}`);
  // A claim can sit on one line of a split purchase, so its `paid` marker goes on a child.
  const child = after.subtransactions[0];
  await api.updateTransaction(child.id, { notes: 'child one; paid 2026-01-20' });
  const again = (await read()).find((t) => t.id === idA);
  console.log(`notes on a child update: ${JSON.stringify(again.subtransactions.find((k) => k.id === child.id)?.notes)}, `
    + `children still ${again.subtransactions.length}, sum ${again.subtransactions.reduce((s, k) => s + k.amount, 0)}`);

  console.log(`result: A ${a ? 'works' : 'fails'}, B ${b ? 'works' : 'fails'}`);
  process.exitCode = a || b ? 0 : 1;
} finally {
  await api.shutdown();
  rmSync(dataDir, { recursive: true, force: true });
}
