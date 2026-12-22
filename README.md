# actual-mail

Turns your bank's transaction-alert emails into [Actual Budget](https://actualbudget.org)
transactions.

Two commands, one pipe. `actual-mail` reads your mailbox (and optionally the Wise and Up APIs) and
writes normalised rows to stdout as csv or jsonl. `actual-mail-load` reads those rows on
stdin and writes them into Actual. The first half has no idea Actual exists, so the csv goes
into YNAB, Firefly III, Beancount or a spreadsheet just as happily.

## Does it work with my bank?

Probably not yet, and that is the honest answer rather than a disclaimer.

Bundled sources: **Trust Bank (Singapore)** and **UOB (Singapore)**, both via alert email;
**Wise** and **Up Bank (Australia)**, via their APIs rather than email. Only the first two are *parsers* — an API returns
structured data, so there is no mail to parse and no fixture to redact.

Every bank writes its own alert emails and changes them without notice, so nobody can promise
this works for an arbitrary bank. What it does promise:

- A parser only ships if a **redacted sample of that bank's real mail** is in this repo with a
  test asserting the row it produces. No bank is listed on trust.
- When a message matches no parser, the run **exits non-zero and tells you**. It never guesses
  and never silently skips. If your bank redesigns its emails, you find out on the next run
  rather than at reconciliation.

Writing a parser for your bank is about forty lines. See
[docs/WRITING-A-PARSER.md](docs/WRITING-A-PARSER.md).

## Why this exists

Actual's bank-sync providers cover New Zealand, the European Union, North America and Brazil.
None cover Asia-Pacific. Verified 2026-07-28:

| Route | Singapore coverage |
|---|---|
| Akahu / Enable Banking / GoCardless / SimpleFIN / Pluggy | none, no Asia-Pacific |
| Synci (2,900+ institutions, 32 countries) | zero Singapore banks |
| Lunch Flow / `lunchflow/actual-flow` | rides the same providers, same gap |
| Salt Edge | zero Singapore banks |
| SGFinDex | restricted to licensed institutions, and it serves balances rather than a transaction feed |

Scripting a bank login is not an option either: the local banks require a digital-token
approval per session, and defeating your own two-factor authentication is not a foundation for
a published tool. What is left is the one channel banks push without being asked, which is the
alert email.

The alternative most people fall back on, screenshotting the banking app and having a language
model read the numbers, fails *plausibly*. A misread digit becomes a confident wrong number
with nothing to signal it, and the damage surfaces weeks later as a balance that will not
reconcile. Everything here is built for **deterministic extraction that fails loudly** instead.

## Install

Prerequisites:

- **Node 20 or newer.**
- **An IMAP mailbox** holding the alert mail. For Gmail this needs an
  [App Password](https://support.google.com/accounts/answer/185833), never your account
  password.
- **A running Actual server**, if you want the load half. The extract half needs nothing but
  the mailbox.
- Only if you use `scripts/run.sh` to put it on a schedule: `bash`, `docker`, `flock`,
  `timeout`, `curl`, `md5sum`, `python3`, `mktemp`, `awk`, and a GNU `date` that accepts `-d`.
  The macOS system `date` does not. `run.sh` preflights `flock`, `curl`, `python3`, `md5sum`
  and `docker` at startup and aborts naming the missing one — those are the five whose absence
  would otherwise fail silently or take the alert channel down with it. The rest fail loudly on
  first use.

This is a GitHub project, not an npm package, so there is nothing to install from the
registry. Clone it:

```bash
git clone https://github.com/thelogicmatrix/actual-mail.git
cd actual-mail
npm install
```

Or install the two commands globally straight from the repo:

```bash
npm i -g github:thelogicmatrix/actual-mail
```

Or build the container, which is what the scheduled runner uses:

```bash
docker build -t actual-mail .
docker run --rm actual-mail --help
```

The tag matters. `scripts/run.sh` defaults its image to `actual-mail`, so building under
another name gives you `Unable to find image` at 05:30 rather than at build time. Build a
differently-named image on purpose and set `ACTUAL_MAIL_IMAGE` to match.

## Quickstart

From a clean checkout to a row you can read, ending in a dry run. Nothing here writes to your
budget.

**1. Turn the alerts on.** The feed is only as complete as your bank's alert settings. In the
bank's app, set the transaction-alert threshold to **$0.00**, or the lowest it allows, for
every account and card you want tracked. Anything under the threshold never generates mail and
so never reaches this tool.

**2. Fill in the config.**

```bash
cp .env.example .env                  # mailbox and Actual credentials
cp mapping.example.json mapping.json  # row account -> Actual account id
cp config.env.example config.env      # only needed for the scheduled runner, below
```

**3. Extract, and look at what came out.** No credentials for Actual are needed yet.

```bash
node --env-file=.env bin/actual-mail.js --source trust-sg --since 2026-07-01 > transactions.csv
```

Name your bank rather than taking the default. `--source all` includes Wise, and while an unset
`WISE_API_TOKEN` simply skips it, being explicit is how you find out that a source you *did*
configure is failing.

Two things produce exit 1 here *and still leave the rows that did parse in the file*. `UNPARSED
<message-id>` means a message matched no parser — that is the design, not a fault. `SOURCE FAILED
<id>: <reason>` means a whole source was unreachable. A rejected flag *value* also exits 1 but
writes nothing at all, and an unrecognised flag exits 2; see [Exit codes](#exit-codes).

**4. Now fill in the Actual half of `.env`.** Everything from here talks to your budget server,
including the dry run, so `ACTUAL_SERVER_URL`, `ACTUAL_PASSWORD`, `ACTUAL_BUDGET_PASSWORD` and
`ACTUAL_SYNC_ID` all have to be real. Both commands below refuse to start without them and name
the one that is missing.

**5. Find your Actual account ids** and put them in `mapping.json`:

```bash
node --env-file=.env scripts/list-accounts.js
```

**6. Dry run the load.** This talks to your Actual server and reads it, but writes nothing:

```bash
node --env-file=.env bin/actual-mail.js --source trust-sg --since 2026-07-01 --format jsonl \
  | ACTUAL_MAIL_DRY_RUN=1 ACTUAL_MAIL_MAPPING=./mapping.json \
    node --env-file=.env bin/actual-mail-load.js
```

Every row it would write is printed as a `DRY` line on stdout, and the already-present count is
real because the dry run goes through the same code against the same live account. Only the
write is stubbed. Those lines carry an amount and a payee, and go to stdout rather than stderr
deliberately: under `scripts/run.sh` the loader's stderr is what the alert's reason line is
derived from, and it is the first thing a future change might send outward wholesale.

A dry run downloads the budget into a fresh temporary directory, removed when it exits, rather
than opening `ACTUAL_DATA_DIR`. The Actual client syncs a cached budget when it opens it and again
when it shuts down, so a rehearsal over the real cache could upload changes an earlier run left
pending there. `actual-mail-tend` does the same in its own dry run.

Tend's preview reads the live budget, which does not hold the rows the loader's dry run only
proposed. So a rehearsed sweep can show a row as a `DRY` import and also report the Wise balance
as differing by the same money. The real run imports first and checks the balance after, so it
does not do both.

**7. For a real import**, drop `ACTUAL_MAIL_DRY_RUN` and set
`ACTUAL_MAIL_RECONCILED_THROUGH` to the last date you reconciled. The loader refuses to run
without it, on purpose. See the configuration section below.

## Configuration

Every variable the code reads. The `.example` files between them declare only some of those, so
read this table rather than the examples.

> **Quoting depends on who reads the file.** `node --env-file` (local development) treats `#`
> as a comment **mid-value** and silently truncates a secret containing one, so **quote every
> value** in `.env`. `docker run --env-file` (the container) takes values **literally** and
> would keep your quotes as part of the secret, so **do not quote** in the files the container
> reads. Getting this backwards produces an error indistinguishable from a wrong password.
> `scripts/set-env-value.js` writes a correctly quoted local value without it ever appearing
> in a shell argument or your terminal history.

### Mailbox, read by `actual-mail`

| Variable | Example | What it is |
|---|---|---|
| `IMAP_HOST` | `imap.gmail.com` | Server holding the alert mail. |
| `IMAP_PORT` | `993` | Port. The connection is always TLS. |
| `IMAP_USER` | `you@example.com` | Mailbox login. |
| `IMAP_PASSWORD` | `abcd efgh ijkl mnop` | App Password, not your account password. |
| `IMAP_MAILBOX` | `INBOX` | Folder to search. Defaults to `INBOX`. |

### Wise, optional

| Variable | Example | What it is |
|---|---|---|
| `WISE_API_TOKEN` | `1a2b3c4d-...` | Personal API token. Leave it unset if you do not use Wise: `--source all` then skips Wise entirely. An explicit `--source wise` with no token still fails loudly, because there you have said you want it. |

Make the token in the Wise app under Settings, API tokens. A plain personal token in an
`Authorization: Bearer` header is enough for the balance-statement endpoint, so there is no
signing keypair and no second secret to store. Two things to expect: the token is restricted
to the addresses you allowlist, so calls from anywhere else return **403** and the run fails
loudly, and every currency balance you hold becomes its own row account named
`wise-<currency>`, so each one needs its own key in `mapping.json`.

### Up Bank, optional

Reads settled transactions from every Up account through [Up's personal API](https://developer.up.com.au),
on every run. It only reads.

| Setting | Where | What it is |
|---|---|---|
| `UP_API_TOKEN` | `.env` | Personal access token, made in the Up app under Data Sharing. Unset, the source is off and says nothing. Up allows one token at a time, so making a new one ends the old. |
| `UP_START_DATE` | `config.env` | `YYYY-MM-DD`, the first day you did **not** log by hand, as the Up app shows days. Purchases made before it are skipped, even ones that settle later. Required once the token is set. |
| `up-<account id>` | `mapping.json` | One key per Up account. Several Savers can share one Actual account. `actual-mail --up-accounts` lists the keys. An account you don't track, such as a joint one, takes `"untracked:up-<account id>": null`. |
| `up-transfer:<text>` | `mapping.json` | Recognises moves to and from your account at a bank with no feed. The value is that account's Actual id. |

**Keep the Actual accounts in AUD.** An Up row is written at the AUD figure Up settled, whatever
`BASE_CURRENCY` is, and is never converted. A foreign purchase carries its original amount and
currency on the row and in the transaction's note.

**Only settled transactions are imported.** A purchase is dated the day it was made, as the Up
app shows it, not the Singapore day. If that day has
been reconciled by the time it settles, it takes the settlement day instead, so the floor cannot
lose it. Each run asks for everything since `UP_START_DATE`, because Up filters on the day a
transaction was created and a shorter window would miss one that settles late.

**Moves between your own Up accounts are transfers.** Up names the other account, so nothing is
guessed, and one row is enough to book both legs. That matters for round-ups, which Up reports on
the Saver only. A move to a Saver that is not in the mapping is imported as an ordinary row and
reported.

**Moves to another bank need `up-transfer:<text>`.** The text is matched, ignoring case, against Up's
description and raw bank text. Card purchases are never matched, because a shop can share a bank's
name. Text that fits two keys for different accounts is left as an ordinary row. A payment to
someone else that contains the text would be booked as a transfer, so use the longest text that
fits. Until you have a key, bank transfers are imported as ordinary rows, the run line counts them
as `N Up move(s) imported as ordinary`, and stdout names each on an `UP ORDINARY` line, which is
where to read the text for the key. Adding a key does not change rows already imported. Each one still
above the floor is reported as `UP MOVE NOT LINKED` until you link it by hand.

**A move already in your budget is not booked twice.** Before writing one, the loader looks for a
linked transfer you entered yourself on or after `UP_START_DATE`: same two accounts, same direction
and amount, within 7 days, and nearer to this move than to any other. One match takes the move's id
and keeps your date, notes and category (`ADOPTED MOVE`). With two or more it writes nothing and
lists them (`UP MOVE UNCLEAR`). An entry from before the start date is never matched, for moves and
purchases alike.

An imported move counts as booked only while it is a transfer between the right two accounts for the
right amount. One that is no longer a transfer (`UP MOVE NOT LINKED`), or is linked to another account
or for another amount (`UP MOVE LINKED DIFFERENTLY`), is listed and left alone. That happens after
you correct an `up-transfer:` key: fix the earlier transfer by hand. All three kinds also raise a
notice carrying only a count.

#### Switching it on

Stop logging Up by hand from the start date. Then, in the deployment directory:

1. Build the new image under its own tag, so scheduled runs keep the old one:
   `docker build -t actual-mail:up <source>`.
2. Put `UP_API_TOKEN` and `UP_START_DATE` in a temporary `up.env`, mode 600, and list the accounts:
   `docker run --rm --env-file up.env actual-mail:up --up-accounts`.
3. Copy `mapping.json` to `mapping.up.json` and add the `up-` keys there.
4. Rehearse. This reads Up and the budget and writes to neither:

   ```bash
   docker run --rm --env-file up.env actual-mail:up --source up --format jsonl > up.jsonl
   docker run --rm -i --network <network> --env-file .env --env-file config.env --env-file up.env \
     -e ACTUAL_MAIL_DRY_RUN=1 -e ACTUAL_MAIL_MAPPING=/app/mapping.json \
     -v "$PWD/mapping.up.json:/app/mapping.json:ro" \
     --entrypoint node actual-mail:up /app/bin/actual-mail-load.js < up.jsonl
   ```

   Check the `DRY` lines against the Up app, and add an `up-transfer:` key for any `UP ORDINARY` line
   that is a move to your other bank. `UP HAND ENTRY BEFORE START` lists transfers you entered in the
   week before the start date for the same amount as a new one. They are left as they are and the new
   one is booked, which is right for a regular transfer. Look only for one that you entered under an
   earlier day than Up shows, which would then be in the budget twice.
5. Go live in this order: tag the new image `actual-mail`, replace `mapping.json`, add
   `UP_START_DATE` to `config.env`, and add `UP_API_TOKEN` to `.env` last. The token is what switches
   the source on. An older image refuses an `up-transfer:` key and stops every source, so the image
   goes first.
6. Run `run.sh` once, compare the balances with the app (which also counts held purchases), and
   delete `up.env`, `up.jsonl` and `mapping.up.json`.

#### Switching it off

Remove `UP_API_TOKEN` from `.env`. The next run skips Up and nothing else changes. Imported rows stay.
Before going back to an image without this source, also remove the `up-transfer:` keys.

### Actual, read by `actual-mail-load`

| Variable | Example | What it is |
|---|---|---|
| `ACTUAL_SERVER_URL` | `http://localhost:5006` | Your Actual server. From inside a container this must be the in-network address, not the one your browser uses. |
| `ACTUAL_PASSWORD` | | Server login. |
| `ACTUAL_BUDGET_PASSWORD` | | The budget file's own encryption password. |
| `ACTUAL_SYNC_ID` | | The budget's sync id, from Actual's settings under Advanced. |
| `ACTUAL_DATA_DIR` | `/app/.actual-cache` | Where Actual keeps its local cache. Defaults to `.actual-cache` beside the package, not beside your shell. |
| `ACTUAL_MAIL_MAPPING` | `./mapping.json` | Path to the account map. Required. |
| `ACTUAL_MAIL_RECONCILED_THROUGH` | `2026-07-26` | The reconciliation floor, `YYYY-MM-DD`. Required for a real import. |
| `ACTUAL_MAIL_DRY_RUN` | `1` | Set to `1` to print what would be written and write nothing. **Command line only — never put this in `config.env`.** A scheduled run whose loader reports a dry run is failed by `run.sh` and named in `reason=`, because otherwise it is a deployment that writes nothing while every instrument reads healthy. |

Actual needs **two** passwords when the budget file is end-to-end encrypted:
`ACTUAL_PASSWORD` for the server login and `ACTUAL_BUDGET_PASSWORD` for the file itself.
Supplying only the first authenticates fine and then fails at download, which reads like a
sync problem rather than a missing credential.

### Money

| Variable | Default | What it is |
|---|---|---|
| `BASE_CURRENCY` | `SGD` | The currency your Actual budget is denominated in. Anything else is foreign and takes the conversion path. |
| `FX_MARKUP` | `0.003` | Fraction added to the reference rate to approximate what the bank charges. A **fraction**, so `0.003` is 0.3% — `0.3` would mean 30%, and values above `0.1` are refused for that reason. Applied as a cost in both directions: a debit takes slightly more out than the mid-market rate, a refund puts slightly less back in. **Alert-derived rows only.** A Wise row arrives from the API after the conversion already happened at Wise's own rate, so it converts at mid with no markup — modelling a spread there would book a cost nobody was charged. |

**Set `BASE_CURRENCY` if your budget is not in Singapore dollars.** It decides which rows get
converted and which are taken at face value, so a wrong value quietly writes wrong amounts,
and it is the one setting a non-Singapore user has to get right. Rates are ECB reference rates
from [frankfurter.dev](https://frankfurter.dev), free and keyless. If the rate service is
unreachable, a run containing a foreign row fails rather than importing a guess.

### Tend, read by `actual-mail-tend`

It also reads everything `actual-mail-load` reads. Both are optional. See
[After the import](#after-the-import) for what each one turns on.

Under `scripts/run.sh` these go in **`tend.env`** beside `.env` (see `tend.env.example`), never in
`config.env`. `run.sh` sources `config.env`, so a payee name like `Some Payer Ltd` there runs
`Payer` as a command. `tend.env` is never sourced: `run.sh` passes it to the loader and tend
containers with `docker run --env-file`, which takes values literally, so write a name with spaces
as it is and do not quote it.

| Variable | Example | What it is |
|---|---|---|
| `ACTUAL_MAIL_CLAIM_PAYER` | `Example Employer` | The payee whose credits are expense-claim payouts, such as your employer's expense payouts. Matched case-blind against the payee as written and as cleaned. Unset, claims are never split. A credit from this payee is never filed as a refund either way. |
| `ACTUAL_MAIL_CLAIMS_CATEGORY` | `Claims` | A category **name**, not an id, matched case-blind to exactly one category. It takes the gap line when a claim's claimed figure differs from what was spent, and the line for a claimed spend that has no category of its own. Unset, or naming no single category, a payout that needs it is left for you with a notice. |

### Scheduled runner, read by `scripts/run.sh` and `scripts/watchdog.sh`

| Variable | Default | What it is |
|---|---|---|
| `ACTUAL_MAIL_IMAGE` | `actual-mail` | Image tag to run. |
| `ACTUAL_MAIL_NETWORK` | `bridge` | Docker network to join, so the Actual server is reachable as a sibling container. |
| `ACTUAL_MAIL_SWEEP` | `1` | `1` is the daily sweep, `0` the hourly top-up. The caller decides: a value passed by the cron entry wins over one in `config.env`, which is only consulted when the caller passes neither. Same for `ACTUAL_MAIL_WINDOW_DAYS`. |
| `ACTUAL_MAIL_WINDOW_DAYS` | `7` sweep, `1` top-up | How far back to fetch. |
| `ACTUAL_MAIL_WISE_WINDOW_DAYS` | `60` | How far back the sweep fetches Wise, which it does on its own wider window. A Wise row the feed once dropped is imported on the next sweep, and dedupe makes the overlap free. Mail keeps the run's window. The hourly top-up does not use it. |
| `ACTUAL_MAIL_STALE_MIN` | `90` | How long the watchdog tolerates no **completed** run before calling the feed dead. It reads `runs/.last-complete`, which only a finished run writes — a run that bailed out early still appends to `run.log`, so log freshness is not evidence the feed ran. The default assumes hourly top-ups; a sweep-only deployment wants about `1500`. |
| `ALERT_WEBHOOK_URL` | | Failure alerts. Anything accepting a json post with a `content` field, which covers Discord and Slack-compatible webhooks. Empty disables it, and a clean run posts nothing either way. The message carries the **reason line only** — the class of fault, composed by `run.sh` — and never the raw stderr behind it, so diagnosis past that point means reading `runs/run.log` on the host. A webhook provider retains what it is sent indefinitely, and stderr is whatever this tool and every library under it happened to print. |
| `HEARTBEAT_URL` | | Push-style heartbeat, pinged on success. `status=up\|down` and `msg` are appended as query parameters, which is **Uptime Kuma's** convention. Unset means no heartbeat and never a failed run. |
| `HEARTBEAT_FAIL_URL` | | Where to ping on failure, for monitors that do not read `status`. **Healthchecks.io needs this** — it signals failure with a `/fail` URL suffix and ignores unknown query parameters, so without it a failing run pings the success endpoint and marks your check UP. Set it to `<your-url>/fail`. Cronitor uses `state=`. Unset, a failing run beats `HEARTBEAT_URL` with `status=down`. |

One more exists and is not part of running the tool: `FX_OBS` is read only by
`scripts/fx-calibrate.js`, a development script that measures the markup above against your own
past statements.

`config.env` (see `config.env.example`) holds the runner's settings, kept separate from `.env`
so bumping one date does not mean touching a secrets-managed file. The optional `tend.env` (see
`tend.env.example`) holds tend's two settings, which are names and can contain spaces, so it is
handed to the containers and never sourced.

### `mapping.json`

Keys are the `account` values the parsers emit, and each maps to an Actual account id. A
missing key is a hard error rather than a skip, so the first run doubles as a completeness
check. It lists every missing key at once.

```json
{
  "card": "<actual account id>",
  "main": "<actual account id>",
  "0000": "<actual account id>",
  "wise-sgd": "<actual account id>",
  "pot:Buffer": "<actual account id>",
  "no-inbound-alert:0000": "<actual account id>",
  "untracked:wise-aud": null,
  "up-<up account id>": "<actual account id>",
  "up-transfer:Other Bank": "<actual account id>"
}
```

Eight shapes appear there, and `mapping.example.json` shows all of them: a named account a
parser chose (`card`, `main`), the last four digits of an account the alert email quoted, a
Wise currency balance (`wise-<currency>` in lower case), `pot:<Pot Name>` for a savings pot,
`no-inbound-alert:<key>` and `untracked:<key>`, both described below, and `up-<account id>` and
`up-transfer:<text>`, described under [Up Bank](#up-bank-optional).

`no-inbound-alert:<key>` records one measurement: **that bank sends you no alert when money
arrives.** Its value is the same account id `<key>` itself maps to.

An alert whose payee names one of your own accounts ("A/C ending 0000") describes both sides of
a transfer in one email, and this is what lets the far side be booked from it. That is only
safe where the receiving bank cannot send an alert of its own — otherwise its alert imports
beside the leg already created here and the money arrives twice. So the entry is a licence, and
you give it by checking: move a small amount in, and confirm nothing arrives from the receiving
bank while the sending bank's alert does. Without the entry, such a payee is just a payee.

A licence is a claim about a bank, and a row in the same run is that bank's own behaviour.
**The licence holds unless the same run contains a row this one pairs or contests with.** Every row
handed to the run counts as evidence, including one the reconciliation floor then skips: an archive
re-piped after the floor has moved past part of it splits a pair across the floor, and the leg that
survives must not treat its own counterpart's absence as permission. Two ways
to be that row. It paired with a counter-leg and the pair was **refused** because one of the two
legs was already in your budget: the payee is left alone, both rows import separately, and the run
counts a transfer left unlinked. Or it was **contested** — it had two or more candidate
counter-legs, or its single candidate had others of its own — which pairing refuses rather than
guesses at, and the run line reports as ambiguous. Either way the payee stays a payee and no far
leg is invented. Where the pair is found and neither leg is in the budget, it is simply booked as
a transfer, one transaction with the transfer payee counted in `transfers`, so the licence is
bypassed there too, by the evidenced route rather than the claimed one.

A counter-leg that pairing never treated as a candidate at all leaves the licence fully in force,
and there are four ways to be that: the two legs are more than two minutes apart, they are in
different currencies, the counter-leg is a **pot** transfer (pot moves have their own path and are
excluded from pairing), or the legs arrived in different runs. Finding those would mean a general
search for an opposing row, which was deliberately declined. They are what the licence carries
alone, and they are why it has to be a measurement rather than an opinion.

One more thing the licence buys, and it is a real cost. A payee is read as naming your own account
whenever it contains any four-digit group that a mapping key matches, and a mapping key carries no
bank name — four digits is all a payee gives you. So paying a third party whose account happens to
end in the same four digits as a licensed account books that spend as an internal transfer: a
phantom credit appears in your own account and the expense disappears from your budget. Roughly one
outbound transfer in ten thousand, per licensed account. There is no cheap fix in code, so licence
only the accounts you actually need, and treat an unexplained credit into a licensed account as
this until proven otherwise.

`<key>` must be a **four-digit account key** in its own right, since four digits is the only
thing a payee can name. A `no-inbound-alert:<key>` with no matching `<key>` beside it, or over a
named key like `main`, is unreachable — the payee is resolved through the ordinary four-digit key
first — so the licence does nothing and transfers into that account quietly go back to being
ordinary spends. The loader warns when it finds one, counting them on stderr and naming them on
stdout, and imports anyway: an inert licence loses a link, not money.

### Source accounts you do not track

`untracked:<key>` says the opposite of every other entry: **this source account is not in the
budget at all.** Its value is `null`, because there is no account to name.

Wise is why it exists. Wise holds a separate balance per currency and the parser emits one key
per balance — `wise-sgd`, `wise-aud`, `wise-usd` — but a budget usually carries a single Wise
account, denominated in one currency. Point `wise-aud` at that SGD account and an AUD movement
is converted at the day's rate and written as an SGD debit that never happened. Two of those had
to be deleted by hand before this existed.

**Give one entry per non-base balance, not just the one that has bitten you.** Every
`wise-<currency>` key other than your base currency needs its own `untracked:` entry, or the
first movement in the currency you skipped invents a debit exactly as the others did. The keys
in force are printed on stdout at the start of each run so you can see which ones you have.

Leaving the key out instead is not the same thing. An unmapped account is a hard error, on
purpose, so one AUD movement would fail the whole run rather than one row. `untracked:` is the
way to say *deliberately absent* rather than *forgotten*.

Rows from an untracked account are set aside before anything else looks at them: before the
reconciliation floor, before transfer pairing, and before any FX rate is fetched. They are
counted on the run line as `N untracked`, never silently dropped. A rate outage cannot fail a
run whose only foreign rows are untracked ones. The keys in force, and how many rows each matched
this run, are printed on stdout at the start of every run.

Turning a key on does **not** revisit history. Rows already imported from that account under the
older mapping stay exactly where they are — delete them by hand if you want them gone.

**Delete the ordinary key when you add the untracked one.** Keeping both is refused, and not for
tidiness: while `wise-aud` still resolves, the account is only untracked on the way *in*. A payee
naming it is looked up through the ordinary key and never consults the licence, so the account
stays a legal **target** for a transfer leg invented from that payee — money written into an
account you have declared outside the budget, and a doubled leg where its own row was already
imported under the older mapping. Refusing the pair is what makes `untracked:` mean unresolvable,
which closes the direct write, transfer pairing and licence targeting in one place instead of
three.

A **typo is refused rather than absorbed**, and it has to be, because the failure is not a
missing import but an invented one: `untraked:wise-aud` is not a licence, so the ordinary key
beside it still resolves and the row is converted into the wrong account with the run reporting
success. The mapping has exactly four legal prefixes — `pot:`, `no-inbound-alert:`,
`untracked:`, `up-transfer:` — and any other prefixed key stops the run. So does an `untracked:` key whose value
is not `null`, and one written over a pot target, which could never have fired. All of them are
reported in one run rather than one per run.

One typo survives all of that: a slip in the **key** half. `untracked:wise-uad` is a legal
prefix with a null value and no colon, so nothing refuses it — it simply matches nothing, and if
you also forgot to delete `wise-usd` its rows keep importing. That is what the row count beside
each key in the in-force listing is for; a `0 rows this run` against a key you expected to fire,
over a 7-day sweep, is the signal. Delete the ordinary key and the same typo becomes a loud
unmapped-account error instead, which is the better reason to follow the instruction above.

`untracked:` names a row's **source account**, never a pot. A pot move is two-sided and the pot
itself is inside the budget, so a pot move out of an untracked account is a hard error rather
than a row set quietly aside — the money really did arrive in the pot.

### The mirrored leg is cleared

A transfer is one transaction with a transfer payee; Actual creates the counterpart itself. It
creates it **unchecked**, whatever the leg we wrote says, so every transfer this loader booked
used to leave one side uncleared. Measured against a throwaway budget, and visible in a real one:
three pot moves had been sitting half-checked since July.

The loader now clears it, and is narrow about what counts as its own: no `imported_id` (so Actual
made it, not an importer), a `transfer_id`, the transfer's own date, and exactly the opposite
amount. A row you left unchecked on purpose is your business. It only ever sets the flag, never
clears it, so a re-run does nothing and the `N mirror(s) cleared` count staying non-zero would
mean the pass is not sticking.

The reasoning is the same one `toActualTxn` already makes for the leg it writes: the alert is the
bank confirming the movement, and both sides of a transfer happened.

### When one leg arrived in an earlier run

The two legs of one transfer routinely arrive separately. A Trust alert is an email and the Wise
leg comes from an API, and an hourly cadence splits them whenever they straddle the boundary. The
second leg then finds the first already in your budget as an ordinary transaction.

Those are **relinked**: the stale row is deleted and the pair is written fresh as one two-sided
transfer, counted as `N transfer(s) relinked`. Deleting and re-creating rather than converting the
existing row in place is deliberate, and measured. Actual accepts a payee change onto an existing
transaction and then silently declines to create the counterpart, which on 2026-08-28 removed a
real 2.53 from a live budget and reported success. Creating a transfer is the path the loader
already uses for same-run pairs, and it works.

**A relink deletes a transaction already in your budget.** It never deletes one that any of the
nine refusals below covers. Among them: it is reconciled, it is dated on or before
`ACTUAL_MAIL_RECONCILED_THROUGH`, it carries a category or notes that are not blank, it is a split
parent, or it satisfies a schedule. A change outside that list does not protect a row. In particular, a hand
entry the loader adopted whose only change from the bank's row is a payee you typed, with no
category and no notes, can be the row a relink replaces, and the payee name you typed goes with it. Every deletion is named on stdout, and the count is separate from `transfers`
in the run line, because "2 transfers" and "2 transfers, one of which replaced a row already in
your budget" are different facts.

**Nine cases are refused** and fall back to reporting `left unlinked`, except a pair that is already
linked, which is skipped and not counted. Every one costs a link and nothing else, which is the
trade: a missing link is an annoyance, a wrong delete is money or work you cannot get back.

- the existing row is **reconciled** — you have balanced that period, and deleting would unbalance it
- it is dated **on or before `ACTUAL_MAIL_RECONCILED_THROUGH`** — settled history, whatever its
  reconciled flag says
- it has a **category or notes** — someone filed it, and that work would go with the row. Notes that
  hold only spaces or line breaks do not count. This is also what keeps a hand entry the loader
  adopted safe when the other leg arrives later, as long as it has a category or notes: a payee edit
  alone is not checked, and is lost if the row is replaced
- it is **already part of a transfer** — it is not stale, and the pair is already linked, so it is not
  added to the `left unlinked` count
- it is a **split parent** — deleting it deletes every category you typed into the split
- its `imported_id` is the **joined** form — it stands for two source rows, so replacing it with a
  pair covering one of them loses the other
- it **satisfies a schedule** — deleting it shows that schedule as unpaid again
- the same source row is **present more than once**, in two accounts (which happens after a mapping
  change) or twice in one. Deleting one copy and writing the transfer over the top leaves the other
  copy plus Actual's mirrored leg, and the amount is counted twice
- the replacement write would be **filtered by a legacy digest** in the target account, which
  would leave you with a deletion and nothing written

Relinking needs an api that can delete. An external caller supplying only `getTransactions` and
`addTransactions` keeps the old reporting behaviour rather than failing.

`scripts/verify-scratch.js` exercises this against a real Actual budget: it maps Wise balances to
their own account so a pair can form at all, imports one leg alone, then imports everything, and
asserts the stale row is gone, one joined transfer exists, and a third pass changes nothing. That
matters because a stub is written from the same model as the code, and this feature already
shipped one behaviour no stub predicted.

The rule for what counts as a pair is unchanged and deliberately narrow: two minutes, same
currency, equal and opposite, two different resolved accounts. Widening it to catch legs further
apart is how a third-party payment that happens to match an amount becomes a phantom internal
transfer.

Pot moves are written as **two-sided transfers** rather than spends. The row's payee becomes
the target account's transfer payee, so the money leaves one account and arrives in the other
instead of vanishing into a category.

### The reconciliation floor

`ACTUAL_MAIL_RECONCILED_THROUGH` (`YYYY-MM-DD`) is **required** for a real import. Rows dated
on or before it are skipped and counted.

It exists because reconciliation is a human action. Without it, a run backfills history you
have already balanced by hand, and since hand-entered transactions carry no import id, nothing
else would stop the duplicates. Bump it when you reconcile — to the last date you actually
reconciled, **yesterday at the newest**. The loader refuses a floor of today or later: rows are
skipped on `<=`, so a floor of today discards the rest of today permanently, and tomorrow's
sweep skips them again because the floor has not moved.

## After the import

The loader does two things to a row beyond writing it, and a third command, `actual-mail-tend`,
files what is already in the budget.

**Payees are cleaned.** A card descriptor arrives padded with a country code, a phone or reference
number, a city or a processor prefix. The loader strips those, so Actual gets one payee per
merchant instead of one per descriptor variant. The bank's raw text is kept as `imported_payee`,
so a payee rule that matches on it still sees all of it. A descriptor no rule fits passes through
unchanged.

**Hand entries are adopted.** A transaction you typed in before the alert arrived has no import
id, so the dedupe cannot see it, and the alert's row used to be written beside it as a second copy.
Now an incoming row that matches exactly one hand entry on the same account, with the same amount
and sign and dated within 7 days, adopts it instead. The hand entry gets the row's import id and
the bank's date and is marked cleared. Your payee, category and notes stay as you typed them, and
nothing is deleted. A hand entry that is reconciled, on or before the floor, a transfer or a split
is never adopted, and neither is a balance correction row (payee `Balance adjustment`, or notes
starting `Wise balance correction`). An incoming row that is one leg of a transfer pair never adopts
anything, even when the pair could not be linked and the row is written as an ordinary transaction. When one row could be two hand entries, or two rows could be one, nothing is
guessed: the row imports as new and the run raises a notice. The run line counts `N adopted`.

**`actual-mail-tend [--balance]`** reads the last 60 days of every mapped account and runs the
passes below. Nothing reconciled or dated on or before `ACTUAL_MAIL_RECONCILED_THROUGH` is
changed, and nothing is deleted. With `ACTUAL_MAIL_DRY_RUN=1` it prints each change as a `WOULD`
line and writes nothing. Every change is named on stdout, and its last stderr line counts them as
`tend: R refund(s), C claim(s) split, N notice(s), wise <state>`. It exits 0 unless Actual itself
fails.

**Claim payouts are split into the claims they repay.** Mark a spend you will claim back by putting
`CLM<number>` in its notes, with the claim's number from your expense system. Add
`claimed <amount>` when you claimed a different figure from what you spent, as in
`CLM1234 claimed 45.00`. A payout from `ACTUAL_MAIL_CLAIM_PAYER` is split only when exactly one
set of open claims dated on or before it sums to it to the cent. Each claim's line goes under that
spend's category, so the claim nets out, and any difference between claimed and spent gets its own
line under `ACTUAL_MAIL_CLAIMS_CATEGORY`. Each repaid claim then gets `paid <date>` appended to its
notes, which closes it. Any other payout is left for you with a notice: two sets fit, none fits,
the payout is larger than every open claim together, or a `claimed` figure cannot be read (the
word `claimed` with no amount after it counts as unreadable). A credit from the payer with no open
claims dated on or before it is ordinary pay and is left without a notice, even when later claims
are open. A payout larger than its claims is never split automatically, because the
same payer often pays your salary too, and a split would file most of a
salary as claims.

A payout you split by hand counts too. Any line of a split credit from the claim payer whose notes
name `CLM<number>`, in whatever words (`CLM1234 Boat`, `Travel allowance CLM1234`), marks that
claim repaid: it is no longer offered to another payout, and if its spend lacks the `paid` note,
tend adds it with that line's date (`CLAIM MARKED`).

**Do not create an Actual rule that categorises the claim payer's credits.** Tend only splits an
uncategorised payout, so a rule that files it on import hides every payout from the claims pass.

**Refunds are filed under the purchase they offset.** A refund arrives as an uncategorised credit
and sits as income while its purchase still counts as spending. Tend gives it the category of the
latest earlier purchase on the same account from the same cleaned payee, at least the refund's
size and within 60 days, and adds `Refund offset` to its notes. Purchases are compared by date
only. If the purchases on that date carry different categories, the refund is left for you. If
one is still uncategorised, a later run files the refund once you have categorised it. A credit
from the claim payer is never treated as a refund.

**The Wise balance is checked on the sweep.** With `--balance`, tend compares the balance of the
Actual account mapped to `wise-sgd` with the SGD balance of the Wise statement the sweep's extract
read, so both sides describe the same entries. The extract prints that figure as
`WISE_BALANCE_CENTS <n>` on stderr, only when its Wise source succeeded, and `run.sh` passes it to
tend as `ACTUAL_MAIL_WISE_BALANCE_CENTS`. Tend never fetches a balance of its own, since a debit
settling between the extract and a later fetch would look like a gap.

**The check alerts and never writes.** Any gap, a cent or many dollars, gives `wise off` and the
notice `Wise balance differs from Actual, the likely rows are listed on the host`. The notice
carries no amounts. The figures go to stdout as `WISE OFF`, followed by every entry of the last 60
days on that account with no import id, as `UNIMPORTED` lines, since a hand entry is the likeliest
cause. The lines inside a split are left out of that list. An automatic correction for gaps up to
S$1.00 was built and withdrawn before release: a budget rule can turn the inserted
row into a split that a read-back cannot see, which would leave
a wrong adjustment standing. It is an open item in `docs/BACKLOG.md`. With no figure the line says
`wise unknown`, tend prints a notice that the balance could not be checked, and the run does not
fail. Under `run.sh` that notice is alerted only when the Wise source itself worked. When the source
failed, its own `SOURCE FAILED wise` alert, held by the same three-in-six gate as any outage, says
it, and `run.sh` drops the notice so it neither posts past the gate nor adds a second reason.

## The unparsed invariant

*Unparsed* means a message this tool fetched and could not turn into a row. Every fetched
message must do exactly one of three things:

1. match a transaction parser, or
2. match its parser's ignore list, which covers known non-transactional mail such as
   statements and marketing, or
3. be reported as `UNPARSED <message-id>` with a **non-zero exit code**. The subject is
   deliberately not printed: this stderr is what the alert's reason line is derived from, and a bank alert
   subject carries the amount and often the merchant.

There is no fourth outcome and no silent skip. Rows are written to stdout *before* the exit
code is set, so one unrecognised email never discards the batch that parsed correctly.

One message is deferred rather than judged. A mailbox can serve a new message before its
Message-ID header is in place, and the row id cannot be made without one. That message is skipped
for the run and named as `UNREADY uid=<uid>` on stderr, without changing the exit code, and the
next run fetches it again. `scripts/run.sh` records each one in `runs/unparsed.log` and alerts when
the same message is still unready after 3 runs.

The rule extends to whole sources. Each parser and the Wise API are caught independently, so a
source that cannot be reached is reported as `SOURCE FAILED <id>: <reason>` and the other
sources' rows are still written. A transport failure on the Wise API is retried with a widening
delay; an HTTP status never is, because a 403 allowlist does not heal in a second.

The same refusal to guess runs through the load half. An unmapped account is an error rather
than a skip, a foreign row without a rate is an error rather than an estimate, and duplicate
detection is done on this tool's own deterministic import id rather than on Actual's fuzzy
importer, which matches on amount and payee within a date window and had silently dropped two
genuine same-amount spends as already-seen.

## Exit codes

`actual-mail` (extract):

| Code | Meaning |
|---|---|
| `0` | Every fetched message parsed or was ignored. |
| `1` | Either at least one message matched no parser or a source failed — rows that did parse are still on stdout — **or** a flag's *value* was rejected (`--source`, `--format`, `--since`), in which case nothing ran and nothing is written. |
| `2` | A flag was not recognised. The usage is printed and nothing is extracted. |

`actual-mail-load`:

| Code | Meaning |
|---|---|
| `0` | Rows imported, or stdin was empty and there was nothing to do. |
| `1` | Refused to start (`ACTUAL_MAIL_MAPPING` unset, floor missing or malformed, keys missing from `mapping.json`) or failed part way (unmapped account, no rate for a foreign row). |

`scripts/run.sh` exits `0` when a run is clean or was skipped because another was already
holding the lock, `2` when a precondition failed before either half started — a missing
prerequisite binary, or a loader that reported a dry run — and otherwise whatever the extract or
load half returned, including `124` if a container hit its ten-minute timeout.

`scripts/watchdog.sh` exits `0` when the feed is alive and `1` when it is stale and the alert was
**accepted**. It exits `2` whenever it could not deliver a verdict at all: no webhook configured,
a missing `curl` or `python3`, or a stale feed whose alert the webhook rejected. The distinction
that matters is `1` versus `2` — a `1` means someone was told, a `2` means nobody was.

## Running it on a schedule

`scripts/run.sh` is the driver. It runs the extract half, archives the rows under `runs/`,
pipes them into the load half, and posts to a webhook **only on failure**. Copy `run.sh` and
`watchdog.sh` to a deployment directory alongside `.env`, `config.env` and `mapping.json` (and
`tend.env` if you set tend's options), then add
the three cron entries from [the RUNBOOK](docs/RUNBOOK.md#the-cron-entries) — the actual crontab
lines are there rather than here. Plain `docker run`, not compose, so it
works on hosts that have no compose plugin.

Two cadences off one script, and the caller picks which, because the host and the container do
not have to agree about the local hour:

| | `ACTUAL_MAIL_SWEEP` | Window | Archive | Alerts |
|---|---|---|---|---|
| **Sweep**, once daily | `1` (default) | 7 days | `runs/YYYY-MM-DD.jsonl` | any fault the top-up held back, except a source outage |
| **Top-up**, hourly | `0` | 1 day | `runs/YYYY-MM-DD.partial.jsonl` | only a fault the last run did not already report |

The split exists because "alert on every failure" does not survive hourly execution. One
unparsed email sits inside the window and re-fires on every pass. So the top-up suppresses a
repeat of a fault it last reported, the sweep reports what the top-up held back, and a clean run
clears the memory. A standing failure costs one message a day, a new one arrives within the hour,
and nothing is dropped.

One fault is held on **both** cadences: a source that cannot be reached waits until it has failed
**three of its last six runs** before it posts anything, because a resolver blip fixes itself by
the next run and a message per blip is how a channel stops being read. A window rather than a
streak, because a streak counts only *consecutive* failures — a source failing every other run
never reaches three in a row, so a feed that is down half the time would stay silent forever. The
run still logs `extract=1`, still exits non-zero, and records `quiet[wise=1/3]` in its `reason=`
field — failures in the window over the threshold — so a held failure is visible in
`runs/run.log` rather than indistinguishable from health. An unparsed email is never held — a
bank changing its format does not fix itself. See [RUNBOOK](docs/RUNBOOK.md), "Why did a failing run
not alert?".

Because silence no longer proves health, every run appends a line to `runs/run.log`, including
runs skipped for overlapping and including the loader's own counts. `extract=0 load=0` on its
own cannot tell a healthy quiet day from a stale reconciliation floor discarding everything.

`run.log`'s `reason=` field names the **class** of fault, which for a bank redesign is the
constant `matched no parser`. The **instance** goes to `runs/unparsed.log`: the per-message
`UNPARSED <message-id> [note]` lines, timestamped so they join up with `run.log`. That file only
exists once something has failed to parse, so its presence is itself a signal, and a source outage
or a clean run never creates it. It is written before the streak gate decides whether to alert,
because a held alert is exactly when the record matters most.

It records the **message-id, not the subject** — `cli.js` never prints a subject, because a bank
alert's subject carries the amount and often the merchant. The id is enough to pull the message by
hand. Host-side either way: the webhook receives the curated reason line and never this.

`scripts/watchdog.sh` is the dead man's switch, on its own cron entry. Everything in `run.sh`
reports its own failures, which cannot cover the one failure where the job does not run at all:
a lost cron entry, a regenerated schedule, a missing `config.env`. It alerts if
`runs/.last-complete` has not moved in 90 minutes, once a day until fixed. It reads that
sentinel rather than `run.log` because a run that bailed out early still appends to the log, so
log freshness is not evidence the feed ran. Its irreducible limit is stated in the file:
if `config.env` is what went missing, neither script can alert, and closing that needs a
checker on another host.

After downtime the window widens on its own. `run.sh` stamps `.last-clean` when both halves
succeed, and a later run reaches back past that stamp with a day's margin, up to 45 days. A
seven-day sweep alone lost every row older than its window after an outage longer than a week.
Past 45 days `reason=` says `catch-up capped`, and older rows need a manual run with an explicit
`ACTUAL_MAIL_WINDOW_DAYS`. A window set by the caller is never widened.

The loader compares the Actual server's version (from its `/info` endpoint) with its own
`@actual-app/api`. When the server is ahead it prints a `version drift:` line, and `run.sh` alerts
on it while the heartbeat stays up, because loads still work. They stop when a newer client (the
web app, a phone, a script) opens the budget and migrates its schema. From then on every load fails
with `the budget uses a newer schema`. Either way the fix is the same: set the `@actual-app/api` pin
in `package.json` to the server's version and rebuild the image.

The image runs as the `node` user (uid 1000), not root. Run as root, `run.sh` hands `cache/` to
uid 1000 itself. Run as anyone else, `chown -R 1000:1000 cache` once before the first run.

`run.sh` runs `actual-mail-tend` after a load that imported or adopted something, and on every
sweep with `--balance`, including a sweep that extracted nothing and a dry run. Its count line goes
into `run.log` as `tend=[…]`, or `tend=[1]` when it failed. A tend failure alerts on its own `tend`
channel and leaves the run's exit code and heartbeat alone, because the import already stood.
Every `notice:` line from the loader and from tend goes out together as one `notice` alert. A
notice is information rather than failure, so the heartbeat stays up, and the same set of notices
is not repeated until the next sweep. The sweep also fetches Wise on its own wider window,
`ACTUAL_MAIL_WISE_WINDOW_DAYS`, so a Wise row the feed once dropped comes in on the next sweep.
The sweep hands tend the extract's `WISE_BALANCE_CENTS` figure and takes that line out of the
extract's stderr on every run, so a balance never reaches an alert.

Each load that wrote anything leaves a manifest in `runs/written/<run>.ids`, one
`<date> <imported_id>` line per transaction Actual accepted. `actual-mail-undo < runs/written/<run>.ids`
finds those transactions and lists each as `OPEN` (safe to delete by hand) or `CHECK` (reconciled,
settled, a split, or a transfer whose other leg needs a look). It never deletes. An import id
cannot prove which run made a transaction, so the list is for you to act on in Actual.

The sweep deletes `runs/*.jsonl` archives and `runs/written/*.ids` manifests older than 400 days.
The logs are kept.

## Your data

This repo is about your bank transactions, so the files it produces are as sensitive as your
bank statements.

- `runs/` holds the archived rows in plaintext: real merchants, real amounts, real accounts.
  `runs/unparsed.log` holds message-ids of mail no parser matched. No subjects and no amounts,
  deliberately, but a message-id still identifies a real message in your mailbox.
- `config.env` holds your webhook, and `.env` your mailbox and Actual passwords.
- `.actual-cache/` is a local copy of your budget.

All of them are gitignored. Before you commit anything, run the leak gate:

```bash
npm run scan
```

It reads every tracked file and names anything PII-shaped: email addresses, account endings,
merchant strings, identity numbers, phone numbers, private network addresses. It exits
non-zero whenever it has findings, so it is usable as a gate in a hook or in CI. It is not a
substitute for reading your own diff. It catches shapes, not everything.

## Known limitations

1. **Alert amounts are authorisations, not settled amounts.** Converted rows are estimates by
   construction, and a domestic row can still settle at a different figure if a hold changes.
   Every estimated row says so in its note. Monthly reconciliation is expected, not
   exceptional.
2. **Cross-source double counting, narrowed to unambiguous pairs.** A transfer between two of
   your own accounts appears in both feeds. Two legs are paired and written as one two-sided
   transfer when they are in the same currency, within two minutes, non-zero and equal and
   opposite, resolving to **different** Actual accounts, and each is the other's only candidate.
   Miss any of those and both rows import as ordinary transactions: legs in different currencies
   are never paired at all, legs further apart than the window are not candidates, and legs with
   more than one candidate between them are refused as ambiguous rather than guessed at. Joining
   those up afterwards is yours to do.

   The legs no longer have to land in the **same** run. When one is already in your budget the
   pair is relinked, which means **the loader deletes that row** and writes the transfer fresh.
   That is the one place this tool removes something you may have edited. It refuses in the
   cases listed under "When one leg arrived in an earlier run" above.

   The `transfer(s) left unlinked` count is narrower than it sounds: it counts only pairs the
   loader **found** and then refused because one leg was already imported. A pair already linked
   as a transfer in Actual is not counted. A run that sees one leg alone counts
   nothing and says nothing, and the report appears only once a later run's
   extract window holds both rows again. The bundled seven-day sweep does that for you. A narrow
   `--since`, or a source down for more than a week, does not — those legs are simply never
   reported.
3. **Fees and interest never alert**, so they never enter this feed at all.
4. **Conversion depends on an external rate service.** Unreachable means the run fails rather
   than importing an unconverted or guessed number.
5. **Deleting an imported transaction in Actual does not stick.** Dedup asks Actual which
   `imported_id`s it already holds, and Actual soft-deletes: a deleted row is excluded from that
   answer, so the next run imports it again. To correct a row, **edit it** — an edit keeps its
   `imported_id` and the row is recognised as already present. If you need it gone, delete it in
   Actual *and* raise `ACTUAL_MAIL_RECONCILED_THROUGH` past its date, or it will return.
6. **`scripts/run.sh` is the only entry point that takes a lock.** It holds `flock` on `.lock`
   for exactly this reason: dedup reads which rows exist and then writes, and two runs doing
   that at once can both decide the same row is new. Running `bin/actual-mail-load.js` by hand —
   as the Quickstart does — takes no lock, so do not do it while a scheduled run may fire. A
   batch is deduplicated against itself, so a doubled *input* is safe; two concurrent *writers*
   are not.
7. **A scheduled UOB transfer would import as if it had already happened.** UOB uses one template
   for both, wording it "made/scheduled", with no status field and no second date to read, so the
   parser cannot tell them apart. A transfer scheduled for a future value date is written with the
   *scheduling* timestamp as its date, and cancelling it produces no alert this feed can see —
   UOB's status mail carries no amount, so it is ignored rather than reported as unparsed. Your
   budget would then hold spend that never happened, with no offsetting row and no signal to
   notice it by. **Never observed:** all six historical funds transfers in the thirty-message
   sample this parser was built from were executed immediately, each with a counterparty credit
   alert stamped to the same minute.

## Development

```bash
npm test        # the unit suite: offline, no credentials
npm run scan    # the leak gate
```

Fixtures are redacted `.txt` bodies rather than raw `.eml`, so redaction is grep-verifiable. A
merchant split across a quoted-printable line break cannot be grepped for. Quoted-printable
handling is covered in the mailbox tests instead.

`scripts/verify-scratch.js` builds a throwaway **local** budget, with no server and nothing
synced anywhere, imports your rows into it twice, and asserts that the second pass adds nothing
and that every pot move landed as a linked transfer. Run it before pointing the loader at a
budget you care about.

Contributions, and especially parsers for other banks, are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/WRITING-A-PARSER.md](docs/WRITING-A-PARSER.md)
first. The one hard rule is that a parser ships with a redacted fixture and a test.

## Project docs

| Doc | What is in it |
|---|---|
| [BRIEF](docs/BRIEF.md) | what this is, why it exists, what is deliberately out of scope |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | module map, data flow, soft spots |
| [FEATURES](docs/FEATURES.md) | what is live, built, planned |
| [DECISIONS](docs/DECISIONS.md) | every major choice, why, and what was rejected |
| [RUNBOOK](docs/RUNBOOK.md) | deploy, verify, known failure modes |
| [BACKLOG](docs/BACKLOG.md) | open work, with raw drops in [backlog/INBOX](docs/backlog/INBOX.md) |
| [WRITING-A-PARSER](docs/WRITING-A-PARSER.md) | add your own bank |
| [CONTRIBUTING](CONTRIBUTING.md) | what a mergeable change looks like |

## License

[MIT](LICENSE).
