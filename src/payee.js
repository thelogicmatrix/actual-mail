// Card descriptors arrive padded with acquirer noise: a country code, a phone or reference
// number, a city, a processor prefix. Stripping it gives Actual one payee per merchant instead
// of one per descriptor variant. The raw string is kept beside it as imported_payee, so payee
// rules that match on the bank's text still see all of it.
//
// Each rule exists for a case in test/payee.test.js and goes no further. A descriptor that fits
// none of them passes through unchanged, which costs a duplicate payee, never a wrong merchant.

const WISE_PREFIX = /^Card transaction of [\d.,]+ [A-Z]{3} issued by /;

// Only the codes measured in the archive. Any other two capitals may be part of the name (a
// UOB descriptor can end in a place such as HK), so they stay. Spaced (` US`) or glued to a
// digit (`0SG`, digit kept), as ONE alternative applied once: two passes took a second code
// off the merchant, `Example 4ID US` becoming `Example 4`.
const COUNTRY = /(?: |(\d))(?:SG|US|GB|MY|ID|AU)$/;

const PHONE_OR_REF = /\s\+?\d[\d -]{6,}$/;
const URL_TOKEN = /\s\S+\.\S+\/\S*$/;

// The captured `\S` means the city is only stripped when merchant text precedes it; leading
// whitespace alone does not count.
const CITY = /(\S)\s+(?:SINGAPORE|KUALA LUMPUR|K_LUMPUR|KLUMPUR|PETALING JAYA|PETALINGJAYA|BADUNG)$/i;

// A reference after `*` is noise only when it carries a digit; a name after `*` is the merchant.
const STAR_REF = /\*\s*[A-Z]-?[A-Za-z0-9]*\d[A-Za-z0-9]*$/;
const STAR_PREFIX = /^[A-Z]{2,4}\s*\*\s*/;

export function cleanPayee(raw) {
  let s = raw.replace(WISE_PREFIX, '');
  s = s.replace(COUNTRY, '$1');
  s = s.replace(PHONE_OR_REF, '').replace(URL_TOKEN, '');
  s = s.replace(CITY, '$1');
  s = s.replace(STAR_REF, '').replace(STAR_PREFIX, '');
  s = s.trim();
  return s || raw;
}
