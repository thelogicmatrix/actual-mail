import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, matchUndo, undoWindow } from '../../src/load/undo.js';

// A manifest lists what ONE loader run wrote: `<date> <imported_id>` per line. An archive is not
// one, because a sweep archives every extracted row, including the ones earlier runs imported
// (review, 2026-12-07).
const MANIFEST = '2026-11-25 a1\n2026-11-28 b2+c3\n';
const entries = parseManifest(MANIFEST);

test('a manifest parses to dated ids', () => {
  assert.deepEqual(entries, [{ date: '2026-11-25', id: 'a1' }, { date: '2026-11-28', id: 'b2+c3' }]);
});

test('an archive is refused, because it also holds rows earlier runs imported', () => {
  assert.throws(() => parseManifest('{"id":"a1","date":"2026-11-25"}\n'), /manifest/);
});

test('matches only the exact id written, so half of a joined transfer id is not enough', () => {
  const { remove } = matchUndo(entries, [
    { id: 't1', imported_id: 'a1', date: '2026-11-25' },
    { id: 't2', imported_id: 'b2', date: '2026-11-28' },
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28' },
  ]);
  assert.deepEqual(remove.map((t) => t.id), ['t1', 't3']);
});

test('a reconciled match is kept', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25', reconciled: true }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /reconciled/);
});

test('a match on or before the reconciliation floor is kept', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25' }], { floor: '2026-11-25' });
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /floor/);
});

test('a transfer whose other leg is reconciled is kept, since deleting one leg deletes both', () => {
  const { remove, kept } = matchUndo(entries, [
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'm1' },
    { id: 'm1', imported_id: null, date: '2026-11-28', transfer_id: 't3', reconciled: true },
  ]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /other leg/);
});

test('a transfer whose other leg was not read is kept, not guessed at', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'gone' }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /could not be checked/);
});

test('a transfer whose other leg is open and past the floor is removed', () => {
  const { remove } = matchUndo(entries, [
    { id: 't3', imported_id: 'b2+c3', date: '2026-11-28', transfer_id: 'm1' },
    { id: 'm1', imported_id: null, date: '2026-11-28', transfer_id: 't3' },
  ], { floor: '2026-11-01' });
  assert.deepEqual(remove.map((t) => t.id), ['t3']);
});

test('the window covers every entry with a day either side', () => {
  assert.deepEqual(undoWindow(entries), ['2026-11-24', '2026-11-29']);
});

test('no entries, no window', () => {
  assert.equal(undoWindow([]), null);
});

test('a split is flagged, because its transfer links sit on its parts', () => {
  const { remove, kept } = matchUndo(entries,
    [{ id: 't1', imported_id: 'a1', date: '2026-11-25', is_parent: true }]);
  assert.equal(remove.length, 0);
  assert.match(kept[0].why, /split/);
});
