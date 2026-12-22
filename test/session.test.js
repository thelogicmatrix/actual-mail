import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMapping } from '../src/session.js';

const TMP = mkdtempSync(join(tmpdir(), 'actual-mail-session-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// The JSON parser's message quotes the input around the fault, and mapping.json holds account ids
// and keys. stderr becomes an alert body, so it gets a fixed line and the parser's text is the
// detail, for stdout.
test('a mapping that is not JSON: a fixed composed error, and the parser text only as detail', () => {
  const path = join(TMP, 'bad.json');
  writeFileSync(path, '{"0000": leaky-account-9}');
  const r = readMapping(path);
  assert.equal(r.error, 'actual-mail: mapping.json is not valid JSON, the detail is on stdout');
  assert.ok(!r.error.includes('leaky'), r.error);
  assert.match(r.detail, /not valid JSON/);
  assert.equal(r.mapping, undefined);
});

test('a valid mapping is read, with no error and no detail', () => {
  const path = join(TMP, 'good.json');
  writeFileSync(path, '{"0000": "acct"}');
  assert.deepEqual(readMapping(path), { mapping: { '0000': 'acct' } });
});

test('a missing mapping file still names the path, with no detail', () => {
  const r = readMapping(join(TMP, 'absent.json'));
  assert.match(r.error, /does not exist/);
  assert.equal(r.detail, undefined);
});
