import { makeRow } from '../row.js';
import { retry, ATTEMPTS } from '../retry.js';

// Up's personal API, read only: https://developer.up.com.au, with the machine-readable copy at
// github.com/up-banking/api (v1/openapi.json). Both read on 2026-12-22.
const BASE = 'https://api.up.com.au/api/v1';
const TIMEOUT_MS = 30_000;

const cents = (n) => `${n < 0 ? '-' : ''}${Math.trunc(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, '0')}`;

// Currencies with three decimals, the only ones where three digits after a separator are not
// thousands.
const THREE_DECIMALS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

// The original amount of a foreign purchase as a two-place string, or null when Up's two figures
// disagree. `valueInBaseUnits` is exact but does not say how many decimals the currency has, and
// `value` says it in the currency's own style: Up's example is "-1053698,77" for rupiah. Node's
// own currency table is no help, it gives rupiah none. So the digits come from one and the scale
// from the other, and a figure where they do not match is not trusted.
function originalAmount({ currencyCode, value, valueInBaseUnits }, negative) {
  const base = Math.abs(valueInBaseUnits);
  if (Number(String(value).replace(/\D/g, '')) !== base) return null;
  let decimals = /[.,](\d+)$/.exec(value)?.[1].length ?? 0;
  if (decimals > 2 && !THREE_DECIMALS.has(currencyCode)) decimals = 0;
  const hundredths = Math.round((base * 100) / 10 ** decimals);
  return cents(negative ? -hundredths : hundredths);
}

function typeOf(a, other) {
  if (other) return 'own_transfer';
  const out = a.amount.valueInBaseUnits < 0;
  const card = a.cardPurchaseMethod || a.foreignAmount || /purchase|refund/i.test(a.transactionType ?? '');
  if (card) return out ? 'card' : 'refund';
  return out ? 'transfer_out' : 'transfer_in';
}

// Pure transform, no network. `startDate` is a day as Up shows it, which is the calendar day in the
// timestamp's own offset. So timestamps are passed on as Up gave them, never turned into UTC, and the
// loader reads the day off the front.
//
// `amount` and `currency` are what the merchant asked for, as on a Trust card row. `charged` is the
// AUD Up took, which is the settled figure, so the loader writes that and never estimates a rate.
//
// `date` is when the purchase was made and `settled` when it settled. The start date is compared
// with the first: a purchase made before it was logged by hand, however late it settled.
//
// The round-up is left out of the purchase on purpose. Up reports it as a row of its own on the
// Saver, so adding `roundUp` here would take it out of Spending twice.
export function upRows(transactions, accountId, startDate) {
  const rows = [];
  for (const t of transactions) {
    const a = t.attributes;
    // Asked for in the query too. A held amount can change and a hold can vanish.
    if (a.status !== 'SETTLED' || a.createdAt.slice(0, 10) < startDate) continue;
    const other = t.relationships?.transferAccount?.data?.id;
    const charged = cents(a.amount.valueInBaseUnits);
    const original = a.foreignAmount && originalAmount(a.foreignAmount, a.amount.valueInBaseUnits < 0);
    rows.push({
      ...makeRow({
        source: 'up',
        account: `up-${accountId}`,
        date: a.createdAt,
        amount: original || charged,
        currency: original ? a.foreignAmount.currencyCode : a.amount.currencyCode,
        payee: a.description || '(no description)',
        type: typeOf(a, other),
        rawRef: t.id,
      }),
      charged,
      charged_currency: a.amount.currencyCode,
      settled: a.settledAt ?? a.createdAt,
      ...(other ? { transfer_account: `up-${other}` } : {}),
      ...(a.rawText ? { bank_text: a.rawText } : {}),
    });
  }
  return rows;
}

// `what` names the request in an error without an account id. Transport faults are retried and a
// status never is, as for Wise (src/sources/wise.js). A timeout too, so a silent socket costs this
// source its run and not the whole container's.
//
// A request error's own text is never passed on, nor is it kept as `cause`: Node quotes a header it
// refuses, and that header is the token. Only a code on this list gets out.
const NETWORK_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED']);

async function get(token, url, what) {
  const res = await retry(() => fetch(url, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
  }), { retryIf: () => true }).catch((err) => {
    const code = err?.name === 'TimeoutError' ? 'ETIMEDOUT'
      : [err?.code, err?.cause?.code].find((c) => NETWORK_CODES.has(c));
    throw new Error(`Up unreachable after ${ATTEMPTS} attempts on ${what}${code ? ` (${code})` : ''}`);
  });
  if (!res.ok) {
    const hint = res.status === 401
      ? ' (UP_API_TOKEN is wrong or revoked; Up allows one token at a time, so a new one ends the old)'
      : '';
    throw new Error(`Up ${res.status} on ${what}${hint}`);
  }
  return res.json().catch(() => { throw new Error(`Up sent an unreadable answer on ${what}`); });
}

// Follows links.next until it is null, which is how Up says to page. The link is Up's own absolute
// URL, so it is checked before the token goes with it, and one seen before is a loop.
async function getAll(token, path, what) {
  const data = [];
  const seen = new Set();
  let url = `${BASE}${path}`;
  while (url) {
    if (!url.startsWith(`${BASE}/`) || seen.has(url)) throw new Error(`Up gave an unusable next link on ${what}`);
    seen.add(url);
    const page = await get(token, url, what);
    data.push(...page.data);
    url = page.links?.next ?? null;
  }
  return data;
}

// Trimmed, because a pasted secret often ends in a line break. Anything else a header cannot carry is
// refused here, in words that hold none of it.
function cleanToken(raw) {
  const token = String(raw ?? '').trim();
  if (!token) throw new Error('UP_API_TOKEN is not set');
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('UP_API_TOKEN is not usable: it has a space, a line break or a non-ASCII character inside it');
  }
  return token;
}

export async function listUpAccounts(rawToken) {
  const token = cleanToken(rawToken);
  const accounts = await getAll(token, '/accounts?page%5Bsize%5D=100', 'accounts');
  return accounts.map(({ id, attributes: a }) => ({
    key: `up-${id}`, id, type: a.accountType, ownership: a.ownershipType, name: a.displayName }));
}

// Every account, from the start date, every run. filter[since] works on the day a transaction was
// CREATED, so a window of recent days would never see a purchase that settles after leaving it.
// The loader's dedupe makes the overlap free, and a year of rows is a handful of pages.
export async function fetchUp({ token: rawToken, startDate }) {
  const token = cleanToken(rawToken);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate ?? '') || Number.isNaN(Date.parse(startDate))) {
    throw new Error('UP_START_DATE is not set to a date (YYYY-MM-DD, the first day not logged by hand)');
  }
  // Asked from a day early, because Up's day can start before UTC's. upRows then cuts by the day Up
  // shows.
  const since = new Date(Date.parse(startDate) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const query = new URLSearchParams({ 'page[size]': '100', 'filter[status]': 'SETTLED',
    'filter[since]': `${since}T00:00:00Z` });
  const rows = [];
  for (const { id, type } of await listUpAccounts(token)) {
    rows.push(...upRows(await getAll(token, `/accounts/${id}/transactions?${query}`,
      `${type} transactions`), id, startDate));
  }
  return rows;
}
