import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Why this file exists. Actual releases monthly and a self-hosted server usually tracks the
// latest image. The first NEWER client to open the budget (the web app, a script, the phone)
// migrates its schema, and from then on every load from this tool's pinned @actual-app/api
// fails with `invalid-schema`. On 2026-12-01 the server moved to 26.12.0; on 2026-12-03 a
// 26.12.0 client migrated the budget; loads failed for 3.5 days. The server version is the
// early warning: it moves first, and the gap between it and the pin is the window to rebuild.

// Dotted numeric compare. Actual versions are YY.M.P, so a string compare puts 26.9 after 26.12.
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// The line run.sh greps for. Starts `version drift:` and names only two version strings, so it
// is safe as an alert body. Null when the client is level with or ahead of the server.
// Only dotted numbers are versions. A server answering `"unknown"` (or a dev build) compares
// as 0 against anything, which would print `version ok` and clear a standing drift alert.
const VERSION = /^\d+(\.\d+)*$/;
const known = (server, client) => VERSION.test(String(server)) && VERSION.test(String(client));

export function driftLine(server, client) {
  if (!known(server, client) || compareVersions(server, client) <= 0) return null;
  return `version drift: Actual server is ${server}, this image's @actual-app/api is ${client}. `
    + 'Rebuild with the matching pin before a newer client migrates the budget, or loads stop.';
}

// Positive proof the comparison ran and found nothing, printed on every load that got a server
// version. run.sh needs it to clear a standing drift alert: an hour that never reached the loader,
// or a probe that failed, proves nothing either way and must not clear it.
export function versionOkLine(server, client) {
  if (!known(server, client) || compareVersions(server, client) > 0) return null;
  return `version ok: ${server}`;
}

// Read from the installed package, not package.json's range, because the range is what was
// asked for and the installed copy is what runs. The package's `exports` hides its own
// package.json from require(), so walk up from the resolved entry point instead.
export function clientVersion() {
  try {
    let dir = dirname(createRequire(import.meta.url).resolve('@actual-app/api'));
    for (let i = 0; i < 5; i++, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg.name === '@actual-app/api') return pkg.version;
      } catch { /* not this level */ }
    }
  } catch { /* not installed */ }
  return null;
}

// Best-effort. A server that does not answer /info is reported by api.init() a moment later,
// with a better message than this could give, so a failure here is silent.
export async function serverVersion(serverURL, fetchImpl = fetch) {
  try {
    // Relative to the configured URL with a trailing slash, so a server behind a path prefix
    // (https://host/actual) is probed at https://host/actual/info, not https://host/info.
    const base = String(serverURL).endsWith('/') ? String(serverURL) : `${serverURL}/`;
    const res = await fetchImpl(new URL('info', base), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    return (await res.json())?.build?.version ?? null;
  } catch {
    return null;
  }
}

// An error from downloadBudget that means the budget's schema is newer than this client. The
// pinned client throws `withErrorCode(new Error(<text>), reason)`, so the reason is on `.code`.
// `.reason` and the message are fallbacks in case a release moves it.
export function isSchemaTooNew(err) {
  return err?.code === 'invalid-schema' || err?.reason === 'invalid-schema'
    || /newer database schema/i.test(String(err?.message ?? err));
}
