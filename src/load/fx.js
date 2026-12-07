import { retry, isTransient } from '../retry.js';

// ECB reference rates via frankfurter.dev — free, no key, no account.
// Requested base-currency-based so one call per date covers every currency.
const API = 'https://api.frankfurter.dev/v1';

export const DEFAULT_MARKUP = 0.003;

// A markup approximates a spread the BANK kept on a conversion the bank performed, which is a
// genuine estimate of a settled figure nobody has told us yet. An API source is not that: Wise
// reports the currency it actually holds, so a USD payment out of a USD balance was never
// converted and no spread was charged. Applying the card markup there booked every such row
// ~0.3% off, systematically, in one direction, forever — a known-zero spread modelled as
// non-zero. The rate itself is still an estimate (ECB mid vs the day's real value), so the row
// keeps its "verify at settlement" note; only the invented spread goes.
//
// ponytail: a set, not per-source env vars. FX_MARKUP stays the knob for alert-derived rows,
// which is the only one that has ever needed tuning. Add a source here when it reports a
// currency it holds rather than a converted charge.
export const NO_SPREAD_SOURCES = new Set(['wise']);

export function markupFor(source, markup = DEFAULT_MARKUP) {
  return NO_SPREAD_SOURCES.has(source) ? 0 : markup;
}

// The base currency is the one your Actual budget is denominated in. Everything else is
// foreign and takes the FX path. Defaults to SGD so the original deployment is unchanged
// by the introduction of this setting.
export function baseCurrency() {
  return process.env.BASE_CURRENCY || 'SGD';
}

// Bounded, so a socket that accepted the connection and went quiet cannot hang the loader while
// it holds the flock. Retried on the same policy as IMAP and Wise (src/retry.js), plus a timeout,
// which is this caller's own transient fault. An HTTP error comes back as a response, not a
// throw, so it is never retried. A range request (one call for all dates) was the alternative,
// but the single-date endpoint is what serves a weekend its previous business day's rate.
const FX_TIMEOUT_MS = 15_000;
const fxTransient = (err) => err?.name === 'TimeoutError' || isTransient(err);

export async function fetchRates(dates, fetchImpl = fetch, base = baseCurrency(), { baseMs } = {}) {
  const out = new Map();
  for (const date of new Set(dates)) {
    // The body read is inside the retried call: the timeout covers it, so a socket that sent
    // headers and then went quiet throws here. An HTTP error throws a plain Error, which
    // fxTransient does not match, so it is reported at once rather than retried.
    const json = await retry(async () => {
      const res = await fetchImpl(`${API}/${date}?base=${base}`,
        { signal: AbortSignal.timeout(FX_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`FX rate lookup failed for ${date}: HTTP ${res.status}`);
      return res.json();
    }, { retryIf: fxTransient, baseMs });
    // ECB publishes nothing at weekends or holidays; the response reports which date's
    // rate was actually served, and that goes into the transaction note.
    out.set(date, { rates: json.rates, rateDate: json.date });
  }
  return out;
}

// Returns null for the base currency (nothing to convert) and throws for a currency the
// rate table does not cover — never returns a guessed rate.
export function makeRateLookup(rateMap, markup = DEFAULT_MARKUP, base = baseCurrency()) {
  return (date, currency, source = null) => {
    if (currency === base) return null;
    const entry = rateMap.get(date);
    if (!entry) throw new Error(`no FX rate fetched for ${date}`);
    const inverse = entry.rates?.[currency];
    if (!inverse) throw new Error(`ECB has no ${currency} rate for ${entry.rateDate}`);
    return { rate: 1 / inverse, rateDate: entry.rateDate, markup: markupFor(source, markup) };
  };
}
