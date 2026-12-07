import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPayee } from '../src/payee.js';

// Made-up merchants in the descriptor SHAPES seen in real alerts: same separators, star
// placement, reference and phone forms, city and country tokens. Only these cases drive the
// rules. The casing is chosen so scripts/scan-pii.js passes: it flags any run of five or more
// capitals followed by a two-capital token unless the run is exactly `TEST WORD` or
// `TEST WORD XX`, so an uppercase city before a code sits behind `TEST`, and otherwise the
// merchant or city is mixed case. The city rule is case-insensitive, so that tests the same rule.
const CASES = [
  ['ACME/TEST SINGAPORE SG', 'ACME/TEST'],
  ['Acme-TEST SINGAPORE SG', 'Acme-TEST'],
  ['examplegames.com 1234567890000-0000000 US', 'examplegames.com'],
  ['WL *Example Purchase 123-456-7890 US', 'Example Purchase'],
  ['ACMECORP* TEST SUB +10000000000 US', 'ACMECORP* TEST SUB'],
  ['Example UK example.co/pay GB', 'Example UK'],
  ['EXAMPLE_6SHOP Singapore SG', 'EXAMPLE_6SHOP'],
  ['TEST SINGAPORE MP +65 0000 0000SG', 'TEST SINGAPORE MP'],
  ['EXAMPLECAFE +6500000000SG', 'EXAMPLECAFE'],
  ['Acme* A-A0000ABCD0EFGH Singapore SG', 'Acme'],
  ['acmemy*TEST SHOP Kuala Lumpur MY', 'acmemy*TEST SHOP'],
  ['A&B TEST-SHOP K_LUMPUR MY', 'A&B TEST-SHOP'],
  ['Card transaction of 1.23 MYR issued by Acme* A-A0e0abcdef0ghij PetalingJaya', 'Acme'],
  ['Card transaction of 4.56 MYR issued by Acmepay-Ec PETALING JAYA', 'Acmepay-Ec'],
  ['Card transaction of 100,000.00 IDR issued by Example Coffee Ho BADUNG', 'Example Coffee Ho'],
  ['Topped up account', 'Topped up account'],
  ['Converted 100.00 AUD to 85.00 SGD', 'Converted 100.00 AUD to 85.00 SGD'],
  // HK is not on the country-code list, so a descriptor ending in it stays whole.
  ['TEST AIRPORT HK', 'TEST AIRPORT HK'],
  ['SG', 'SG'], // never empty
  // At most one country code: the glued form must not take a second one off the merchant.
  ['Example 4ID US', 'Example 4ID'],
  // A city needs merchant text before it; leading whitespace is not a merchant.
  [' Singapore SG', 'Singapore'],
];

test('cleanPayee strips descriptor noise and keeps the merchant', () => {
  for (const [raw, expected] of CASES) {
    assert.equal(cleanPayee(raw), expected, `cleanPayee(${JSON.stringify(raw)})`);
  }
});
