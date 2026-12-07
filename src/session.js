// Opening the budget, shared by every bin that reads or writes Actual (actual-mail-load and
// actual-mail-tend). Each check here was learnt on the loader first; the reasons stay beside it so
// a second bin gets the fix rather than a copy that drifts.

import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clientVersion, serverVersion, driftLine, versionOkLine, isSchemaTooNew } from './load/version.js';

// Named, not a raw ENOENT or SyntaxError from node's internals: a bare stack trace here is the
// first thing a first-time user meets. Returns { mapping } or { error, detail? }, and the caller
// prints error on stderr, detail on stdout, and exits.
//
// The JSON parser's message quotes the input around the fault, and mapping.json holds account ids
// and keys, while stderr becomes an alert body. So that case gets a fixed composed line, and the
// parser's own text is the detail.
export function readMapping(mappingPath) {
  if (!mappingPath) return { error: 'ACTUAL_MAIL_MAPPING is not set' };
  try {
    return { mapping: JSON.parse(readFileSync(mappingPath, 'utf8')) };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { error: `ACTUAL_MAIL_MAPPING points at ${mappingPath}, which does not exist. Copy mapping.example.json and fill in your account ids.` };
    }
    if (e.code === 'EACCES') {
      return { error: `${mappingPath} is not readable by this process (the image runs as uid 1000). chmod 644 it.` };
    }
    return e instanceof SyntaxError
      ? { error: 'actual-mail: mapping.json is not valid JSON, the detail is on stdout',
        detail: `${mappingPath} is not valid JSON: ${e.message}` }
      : { error: 'actual-mail: mapping.json could not be read, the detail is on stdout',
        detail: `${mappingPath}: ${e.message}` };
  }
}

// The three credentials api.init() and downloadBudget() need. Unset, they used to reach the Actual
// client as `undefined` and fail somewhere inside it, which reads as a server or sync problem
// rather than as a missing setting. A dry run is NOT exempt: it downloads the live budget too.
export function missingCredential(env) {
  return ['ACTUAL_SERVER_URL', 'ACTUAL_PASSWORD', 'ACTUAL_SYNC_ID'].find((k) => !env[k]) ?? null;
}

// Everything before api.init: the data directory and the client and server versions. Init and
// download stay in each bin, because each bin owns its own failure handling around them: the
// loader lets a download error run through its outer finally, tend names the failed step.
//
// dataDir overrides ACTUAL_DATA_DIR (a dry run of either bin opens a throwaway copy).
// versionLines: the `version drift:` / `version ok:` lines run.sh alerts on and clears with. One
// bin per run prints them, so the alert is not raised twice.
export async function prepareSession(env, { dataDir = null, versionLines = true } = {}) {
  // Package-relative, not cwd-relative: this is normally run from the repo root, and Actual
  // scandirs the cache before creating it.
  const dir = dataDir ?? env.ACTUAL_DATA_DIR
    ?? fileURLToPath(new URL('../.actual-cache', import.meta.url));
  mkdirSync(dir, { recursive: true });

  // A warning, not a refusal: until a newer client migrates the budget, this one still loads
  // fine, and refusing would turn the early warning into the outage it warns about. run.sh reads
  // the `version drift:` line and alerts on it. See src/load/version.js.
  const client = clientVersion();
  const server = await serverVersion(env.ACTUAL_SERVER_URL);
  if (versionLines) {
    const drift = driftLine(server, client);
    const versionOk = versionOkLine(server, client);
    if (drift) console.error(drift);
    if (versionOk) console.error(versionOk);
  }
  return { dataDir: dir, client, server };
}

// The api.init options. Two passwords are in play: this is the server login, and the budget
// file's own encryption password goes to downloadBudget (see downloadOptions).
export const initOptions = (env, dataDir) => ({
  dataDir,
  serverURL: env.ACTUAL_SERVER_URL,
  password: env.ACTUAL_PASSWORD,
});

// The budget is end-to-end encrypted, so downloadBudget needs the file's own encryption password.
// Supplying only the server password authenticates fine and then fails at download, which reads
// like a sync problem, not a missing secret.
export const downloadOptions = (env) => ({ password: env.ACTUAL_BUDGET_PASSWORD });

export { isSchemaTooNew };

// The refusal for a budget a newer client has migrated. Uncaught, this was a stack trace whose
// first line is a path inside node_modules, and that path is all run.log kept for the whole
// 2026-12-03 outage. `actual-mail:` marks a composed line, which run.sh sends as written.
export function schemaRefusal(client, server) {
  return `actual-mail: the budget uses a newer schema than @actual-app/api ${client ?? '(unknown)'}`
    + `${server ? ` (server ${server})` : ''}. A newer Actual client migrated it. Bump the pin in `
    + 'package.json to the server version and rebuild the image.';
}
