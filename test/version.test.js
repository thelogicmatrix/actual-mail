import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, driftLine, versionOkLine, clientVersion, serverVersion, isSchemaTooNew }
  from '../src/load/version.js';

test('versions compare numerically, so 26.12 is newer than 26.9', () => {
  assert.equal(compareVersions('26.12.0', '26.9.1'), 1);
  assert.equal(compareVersions('26.7.0', '26.12.0'), -1);
  assert.equal(compareVersions('26.12.0', '26.12.0'), 0);
  assert.equal(compareVersions('27.1', '27.1.0'), 0);
});

test('a server ahead of the client is drift, and the line says both versions', () => {
  const line = driftLine('27.1.0', '26.12.0');
  assert.match(line, /^version drift: /);
  assert.match(line, /27\.1\.0/);
  assert.match(line, /26\.12\.0/);
});

test('level or client-ahead is not drift, and neither is an unknown version', () => {
  assert.equal(driftLine('26.12.0', '26.12.0'), null);
  assert.equal(driftLine('26.11.0', '26.12.0'), null);
  assert.equal(driftLine(null, '26.12.0'), null);
  assert.equal(driftLine('26.12.0', null), null);
});

test('the installed client version is readable despite the package exports map', () => {
  assert.match(clientVersion(), /^\d+\.\d+\.\d+/);
});

test('server version comes from /info', async () => {
  const fake = async (url) => {
    assert.equal(String(url), 'http://actual:5006/info');
    return { ok: true, json: async () => ({ build: { version: '26.12.0' } }) };
  };
  assert.equal(await serverVersion('http://actual:5006', fake), '26.12.0');
});

test('an unreachable server gives null, not a throw', async () => {
  const fake = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await serverVersion('http://actual:5006', fake), null);
});

test('the schema error is recognised by reason or by message', () => {
  assert.equal(isSchemaTooNew({ reason: 'invalid-schema' }), true);
  assert.equal(isSchemaTooNew(new Error('This budget uses a newer database schema')), true);
  assert.equal(isSchemaTooNew(new Error('network-failure')), false);
});

test('the pinned client reports a migrated budget as code invalid-schema', () => {
  const err = Object.assign(new Error('Could not open budget'), { code: 'invalid-schema' });
  assert.equal(isSchemaTooNew(err), true);
});

test('a path-prefixed server keeps its prefix when /info is appended', async () => {
  let seen;
  const fake = async (url) => { seen = String(url); return { ok: true, json: async () => ({}) }; };
  await serverVersion('https://host/actual', fake);
  assert.equal(seen, 'https://host/actual/info');
  await serverVersion('https://host/actual/', fake);
  assert.equal(seen, 'https://host/actual/info');
});

test('level versions report ok, so run.sh can tell a checked hour from an unchecked one', () => {
  assert.equal(versionOkLine('26.12.0', '26.12.0'), 'version ok: 26.12.0');
  assert.equal(versionOkLine('27.1.0', '26.12.0'), null);
  assert.equal(versionOkLine(null, '26.12.0'), null);
});

test('a version that is not numeric is unknown, so it neither alerts nor clears', () => {
  assert.equal(versionOkLine('unknown', '26.12.0'), null);
  assert.equal(driftLine('unknown', '26.12.0'), null);
  assert.equal(versionOkLine('26.12.0', 'dev'), null);
});
