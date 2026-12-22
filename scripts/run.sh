#!/bin/bash
# The driver. Part 1 reads the mail and the Wise API, Part 2 loads the rows into Actual.
#
# Runs on two cadences off one script:
#   sweep  (ACTUAL_MAIL_SWEEP=1, the default) — 7-day window, reports what the top-up held. Once a day.
#   hourly (ACTUAL_MAIL_SWEEP=0)              — 1-day window, alerts only on something new.
# Which one is running is decided by the CALLER, never by reading the clock here: the host
# and the container do not have to agree about the local hour, and a job that changes
# behaviour based on a timezone is a bug that waits until November to show up.
#
# Deliberately plain `docker run`, not `docker compose` — the Unraid host this is written
# for has no compose plugin (`docker: unknown command: docker compose`, checked 2026-07-28).
#
# Install: copy this, .env, config.env and mapping.json (and tend.env, optional) into $HERE, build the image once
# with `docker build -t actual-mail /path/to/repo`, then cron this script.
#
# That tag is not decoration: it is the default IMAGE below, so building under any other name
# gives `docker run: Unable to find image` at 05:30 rather than at build time. Build a
# differently-named image on purpose and set ACTUAL_MAIL_IMAGE to match.
set -u -o pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNS="$HERE/runs"
STAMP="$(date +%F)"
mkdir -p "$RUNS" "$HERE/cache"

# config.env is sourced HERE, before anything reads a setting out of it. It used to be sourced
# 160 lines further down, after IMAGE, SWEEP and WINDOW_DAYS had already been expanded from the
# environment alone, so setting ACTUAL_MAIL_IMAGE in config.env -- the documented place to set it
# -- silently did nothing and the run pulled the default tag. That is exactly the `Unable to find
# image` at 05:30 that three of this project's own documents warn about, manufactured by the tool
# rather than by the operator.
#
# It stays first for the original reason too: the alert webhook lives in it, so every guard below
# has to be able to report its own failure. They used to exit before alert() existed, and cron
# discards stderr, so the likeliest failure in the system was also its quietest.
[ -f "$HERE/config.env" ] || { echo "missing $HERE/config.env" >&2; exit 2; }

# Sourcing first has ONE casualty, captured here and preferred afterwards: the cadence belongs to
# the caller, and `. config.env` overwrites the environment. So a stray
# ACTUAL_MAIL_SWEEP=0 in config.env silently outranked the cron line that passes it -- turning
# the 05:30 sweep into a second hourly run. That kills the sweep-empty guard below, which is the
# ONLY detector for "nothing is reaching the mailbox search at all", and it does it while every
# other instrument stays green. README and RUNBOOK both say the caller decides; now the code does.
# ACTUAL_MAIL_WINDOW_DAYS rides along for the same reason, smaller blast radius.
#
# ACTUAL_MAIL_IMAGE is deliberately NOT in this list: config.env is its documented home.
CALLER_SWEEP="${ACTUAL_MAIL_SWEEP:-}"
CALLER_WINDOW_DAYS="${ACTUAL_MAIL_WINDOW_DAYS:-}"

# shellcheck source=/dev/null
. "$HERE/config.env"

IMAGE="${ACTUAL_MAIL_IMAGE:-actual-mail}"
SWEEP="${CALLER_SWEEP:-${ACTUAL_MAIL_SWEEP:-1}}"
WINDOW_DAYS="${CALLER_WINDOW_DAYS:-${ACTUAL_MAIL_WINDOW_DAYS:-7}}"
[ "$SWEEP" = "1" ] || WINDOW_DAYS="${CALLER_WINDOW_DAYS:-${ACTUAL_MAIL_WINDOW_DAYS:-1}}"

# Catch-up. The sweep reaches back 7 days, so an outage longer than that lost every row older
# than the window for good: IMAP and Wise both still had them, nothing asked. `.last-clean` is
# stamped by log_run only when both stages succeeded, and the window here reaches back past it
# with a day's margin. Dedupe makes the overlap free. Capped, because past a point the run is a
# backfill someone should be watching. An explicit window from the CALLER is left alone: that is
# a deliberate backfill or rehearsal and already says how far to look.
#
# NEEDED_DAYS is the gap whatever the caller asked for, because log_run moves the stamp only when
# a clean run's window covered it. Otherwise a one-day manual run, after a twenty-day outage,
# erased the other nineteen. The stamp takes the run's START time, so a row that lands mid-run
# is still inside the next window.
MAX_CATCHUP_DAYS=45
CATCHUP_CAPPED=0
NEEDED_DAYS=0
RUN_START="$(date +%s)"
if [ -f "$HERE/.last-clean" ]; then
  gap=$(( (RUN_START - $(stat -c %Y "$HERE/.last-clean")) / 86400 ))
  [ "$gap" -ge 1 ] && NEEDED_DAYS=$((gap + 2))
fi
if [ -z "$CALLER_WINDOW_DAYS" ] && [ "$NEEDED_DAYS" -gt "$WINDOW_DAYS" ]; then
  WINDOW_DAYS=$NEEDED_DAYS
  [ "$WINDOW_DAYS" -le "$MAX_CATCHUP_DAYS" ] || { WINDOW_DAYS=$MAX_CATCHUP_DAYS; CATCHUP_CAPPED=1; }
fi

# The sweep owns the day's archive. An hourly run writes beside it rather than over it:
# same-day truncation would leave a file named for a 7-day question holding one day of
# answer, and the archive exists precisely so "why did this row appear" stays answerable.
if [ "$SWEEP" = "1" ]; then OUT="$RUNS/$STAMP.jsonl"; else OUT="$RUNS/$STAMP.partial.jsonl"; fi

# Heartbeat to a push-style monitor, which is what makes the feed's health visible on a
# dashboard instead of only knowable by reading a log.
#
# Defined ABOVE the lock block so the aborts below can beat down. They used to exit before this
# existed, so a deployment that could not lock at all went dark on the dashboard as well as in
# the channel.
heartbeat() {   # heartbeat <up|down> <msg>
  local url="${HEARTBEAT_URL:-}"
  # `status=up|down` is UPTIME KUMA's convention and nothing else's. Healthchecks.io signals
  # failure with a `/fail` URL SUFFIX and ignores unknown query parameters, so a failing run was
  # posting to the plain success endpoint and marking the check UP -- strictly worse than sending
  # nothing, because a missed ping would at least have gone red. Cronitor uses `state=`.
  #
  # So the failure ping is its own URL. Set HEARTBEAT_FAIL_URL for anything that is not Kuma;
  # unset, a failing run beats the same URL with status=down, which is right for Kuma and is what
  # this deployment has always done.
  if [ "$1" = "down" ] && [ -n "${HEARTBEAT_FAIL_URL:-}" ]; then url="$HEARTBEAT_FAIL_URL"; fi
  [ -n "$url" ] || return 0
  # Best-effort and never fatal - a dead monitor must not fail a run that actually worked.
  #
  # `--get` with --data-urlencode, not a hand-built query string: a message containing a
  # space or an ampersand would otherwise mangle it, which is how the alert payload broke.
  curl -fsS -m 10 -o /dev/null \
    --get --data-urlencode "status=$1" --data-urlencode "msg=$2" \
    "$url" 2>/dev/null || true
}

# Runs overlap the moment one of them hangs, and two containers sharing $HERE/cache is two
# writers on one Actual data dir. Second one out the door does nothing, and says so rather
# than vanishing — a skipped run has to be distinguishable from a run that never fired.
# Two very different failures used to share the "skipped" branch, and only one is benign.
# `flock` missing from cron's PATH, or a .lock that cannot be opened, took the same path: exit 0,
# a log line blaming an overlap that never happened, and -- because the EXIT trap is installed
# further down -- no heartbeat at all, not even a failing one. The feed then ran zero times while
# every instrument reported fine, and the log line sent you hunting a stuck run that did not
# exist. An overlap is routine; not being able to lock is a broken deployment.
#
# flock was the only one checked, and it is not the only one whose absence ends the run in
# silence. alert() needs python3 to build the payload, md5sum to fingerprint it and curl to post
# it: with python3 missing, `payload` is empty, curl POSTs nothing, Discord answers 400 and the
# only trace is one run.log line. That is the same silent-alert-channel failure this file already
# fixed once BY SWITCHING TO python3 -- it fixed the escaping, imported a new dependency, and
# preflighted neither. docker is here because without it every stage fails as `command not found`
# rather than as the unfinished deployment it is.
for cmd in flock curl python3 md5sum docker; do
  command -v "$cmd" >/dev/null 2>&1 && continue
  printf '%s ABORT: %s is not installed (see the README prerequisites)\n' "$(date -Is)" "$cmd" >>"$RUNS/run.log"
  echo "$cmd is not installed" >&2
  heartbeat down "$cmd missing"
  exit 2
done
exec 9>"$HERE/.lock" || {
  printf '%s ABORT: cannot open %s/.lock for writing\n' "$(date -Is)" "$HERE" >>"$RUNS/run.log"
  echo "cannot open $HERE/.lock" >&2
  heartbeat down "cannot lock"
  exit 2
}
if ! flock -n 9; then
  printf '%s skipped: a run was already in progress\n' "$(date -Is)" >>"$RUNS/run.log"
  exit 0
fi

# After the lock, not before: a skipped run used to exit above this line and leak the temp
# file, one per collision, forever.
ERR="$(mktemp)"


# Every run leaves one line behind. Suppressed repeat alerts (below) mean silence no longer
# proves health, so "did the 14:30 run happen" needs an answer that is not an empty inbox.
#
# Exit codes alone were not enough. "extract=0 load=0" is also exactly what a stale
# reconciliation floor silently discarding a week of rows looks like, so the loader's own
# count line is carried into the log rather than left to evaporate into a discarded stderr.
#
# `reason=` exists for the same reason, one level up. The log recorded THAT a stage failed and
# never which failure it was, and the reason lived only in the alert body, which is not kept —
# so of the first 12 `extract=1` runs in 100, only the 3 whose Discord alerts were still to
# hand could be told apart afterwards. A DNS blip and a bank redesigning its emails are the
# same line in this log, and they want opposite responses.
log_run() {
  # Said in the log line, never silently: rows older than the capped window may be gone.
  [ "$CATCHUP_CAPPED" = "1" ] && REASON="${REASON:+$REASON | }catch-up capped at ${MAX_CATCHUP_DAYS}d, older rows not fetched"
  [ -n "${PRUNE_NOTE:-}" ] && REASON="${REASON:+$REASON | }$PRUNE_NOTE"
  [ -n "${MANIFEST_NOTE:-}" ] && REASON="${REASON:+$REASON | }$MANIFEST_NOTE"
  # tend= is absent when tend did not run, its count line when it did, and `1` when it failed.
  printf '%s mode=%s window=%sd extract=%s load=%s%s%s%s%s\n' \
    "$(date -Is)" "$([ "$SWEEP" = "1" ] && echo sweep || echo hourly)" \
    "$WINDOW_DAYS" "${EXTRACT_RC:-aborted}" "${LOAD_RC:-n/a}" \
    "${COUNTS:+ counts=[$COUNTS]}" "${TEND:+ tend=[$TEND]}" "${REASON:+ reason=[$REASON]}" \
    "${DETAIL:+ detail=[$DETAIL]}" >>"$RUNS/run.log"
  # Beat only on a run that actually worked. An aborted start (missing .env, quoted value)
  # leaves EXTRACT_RC unset and must read as down, not as silence — the monitor turning red
  # is the visible half of the same signal the watchdog raises on the webhook.
  # A sweep that found nothing counts as down even though no stage failed. Nothing reaching the
  # mailbox search at all is the failure mode that produces a perfect-looking run, so it must not
  # be the one thing that beats up.
  # A dry run is the third way to reach the end of this script with two zeroes and nothing
  # written, and the only one where the loader itself reported success.
  if [ "${EXTRACT_RC:-}" = "0" ] && [ "${LOAD_RC:-0}" = "0" ] && [ "${RUN_FAILED:-0}" = "0" ] \
     && [ "${SWEEP_EMPTY:-0}" = "0" ] && [ "${DRY_RUN_HELD:-0}" = "0" ]; then
    heartbeat up "${COUNTS:-no rows in window}"
  elif [ "${DRY_RUN_HELD:-0}" = "1" ]; then
    heartbeat down "ACTUAL_MAIL_DRY_RUN=1, nothing written"
  elif [ "${SWEEP_EMPTY:-0}" = "1" ]; then
    heartbeat down "sweep found no rows in ${WINDOW_DAYS}d"
  else
    heartbeat down "extract=${EXTRACT_RC:-aborted} load=${LOAD_RC:-n/a}"
  fi
  # Only log_run touches the sentinel, and only at the very end of a run that got this far. The
  # watchdog reads THIS file rather than run.log, because run.log is also appended to by the
  # skipped and ABORT paths above -- so a deployment whose every run bailed out immediately kept
  # run.log fresh and the dead-man's switch never fired.
  : >"$RUNS/.last-complete"
  # Catch-up's anchor (top of file). Only a run that is clean by the heartbeat's own test, and
  # whose window covered the outstanding gap, or reached the cap, which is as far as any run
  # goes. An empty sweep is not clean: it is the "mail stopped reaching the search" anomaly.
  if [ "${EXTRACT_RC:-}" = "0" ] && [ "${LOAD_RC:-0}" = "0" ] && [ "${RUN_FAILED:-0}" = "0" ] \
     && [ "${SWEEP_EMPTY:-0}" = "0" ] && [ "${DRY_RUN_HELD:-0}" = "0" ] \
     && { [ "$WINDOW_DAYS" -ge "$NEEDED_DAYS" ] || [ "$CATCHUP_CAPPED" = "1" ]; } \
     && { [ "$NEEDED_DAYS" = "0" ] || [ "${PRODUCED:-0}" = "1" ]; }; then
    # That last test: a window widened over a gap of days that extracted nothing at all is the
    # empty-sweep anomaly again, whatever the cadence, so it does not count as covering the gap.
    touch -d "@$RUN_START" "$HERE/.last-clean"
  fi
  rm -f "$ERR" "$ERR.tend" "$ERR.notice"
}
COUNTS=""
TEND=""
NOTICE_DUE=0
PRUNE_NOTE=""
MANIFEST_NOTE=""
REASON=""
DETAIL=""
STREAK_NOTE=""
SWEEP_EMPTY=0
DRY_RUN_HELD=0
PRODUCED=0
trap log_run EXIT

# How many of the last SOURCE_FAIL_WINDOW runs one source has to fail before its alert fires.
#
# A resolver blip takes a source down for a single run and fixes itself — 15 of the first 139
# runs failed extract that way, every one of them a message that needed no action, which is how
# a channel stops being read. Three failures in six runs is not weather.
#
# A RATE, over a fixed window, because the two counters that came before it were both the wrong
# shape and both bought their quiet from the same account. Reset-on-recovery meant a source
# failing two runs in three never reached three CONSECUTIVE failures: 20 failures across 30 runs,
# 0 alerts. Decay-on-recovery (subtract one per clean run) fixed exactly that ratio and left the
# next one open — at a 50% duty cycle the counter goes 1,0,1,0 forever, so 40 runs with half the
# feed missing produced 0 alerts, while 66% produced 17. A window has no such ratio: whatever the
# pattern, 3 failures in 6 runs is 3 failures in 6 runs.
#
# Constants and not ACTUAL_MAIL_* settings on purpose: this is a judgement about one notification
# channel's noise floor, not something a deployment varies, and every env name here costs a row in
# the README table and config.env.example.
SOURCE_FAIL_ALERT_AFTER=3
SOURCE_FAIL_WINDOW=6

# The one-line summary of why a stage failed, for run.log. Kept to the fault's shape and
# stripped of newlines and commas, because run.log is one line per run and stays greppable:
# `SOURCE FAILED <src>` and `matched no parser` are the two answers Part 1 actually gives, and
# they want opposite responses — one is the resolver, the other is a bank changing its emails.
#
# The fallback skips the counting lines, the same ones alert()'s fingerprint strips and for the
# same reason: "9 row(s), 0 ignored" is the FIRST line of every real stderr, it changes whenever
# the feed is busy, and it names no fault at all. A naive `head -1` records exactly that.
# fail_detail <errfile>: what each failed source said, after `SOURCE FAILED <id>: `, for run.log's
# `detail=` field. `reason=` stays the class that RUNBOOK greps. The detail is what tells a 403
# from a DNS blip, and it used to live only in the alert body, so a quiet-gated failure left
# nothing behind at all (Wise, 2026-09-21..23: eight failures, no cause on record).
fail_detail() {
  grep -oE 'SOURCE FAILED [a-z0-9-]+: .*' "$1" 2>/dev/null | sed 's/^SOURCE FAILED //' \
    | LC_ALL=C sort -u | tr '\n' ';' | sed 's/;$//' | tr -d ',[]' | tr -s ' ' | cut -c1-200
}

fail_reason() {   # fail_reason <errfile>
  local r
  # `[a-z0-9-]+` not `[a-z]+`: parser ids are hyphenated since the registry landed, and the old
  # class stopped at the hyphen, recording `trust-sg` as `trust`. This is a run.log concern
  # only — alert() reads the stderr file itself and never calls this, so both faults are still
  # alerted either way. But RUNBOOK's "Why did it fail?" sends you to grep `reason=`, and a
  # truncated id points at the wrong troubleshooting row. Once two banks share a prefix,
  # `sort -u` also folds their distinct faults into one reason and the log stops saying which
  # bank died.
  #
  # `LC_ALL=C` on the sort because collation is locale-dependent: C sorts uppercase first and
  # gives `SOURCE FAILED wise;matched no parser`, en_US.UTF-8 gives the reverse. The reason
  # field is grepped by RUNBOOK and asserted by scripts/test-run-sh.sh, so it has to be the
  # same bytes on the maintainer's host, on the Unraid host (LANG unset) and on a CI runner
  # (UTF-8 by default) — not three orderings of the same fault.
  r="$(grep -oE 'SOURCE FAILED [a-z0-9-]+|matched no parser' "$1" 2>/dev/null | LC_ALL=C sort -u | tr '\n' ';' | sed 's/;$//')"
  # A line the loader composed itself (`actual-mail: ...`) names the fault in words chosen to be
  # safe to send, so it wins. Then the message of an uncaught throw: Node prints the FILE LOCATION
  # first and the message four lines later, so the first-line fallback below recorded
  # `/app/node_modules/.../index.js:<line>` for every run of the 2026-12-03 outage while the
  # message said invalid-schema.
  [ -n "$r" ] || r="$(grep -m1 -E '^actual-mail: ' "$1" 2>/dev/null)"
  [ -n "$r" ] || r="$(grep -m1 -E '^[A-Za-z]*Error( \[[A-Z_]+\])?: ' "$1" 2>/dev/null)"
  # UNREADY is skipped like the counting lines: it is not a fault, and is handled on its own channel.
  [ -n "$r" ] || r="$(grep -vE '^[0-9]+ (row|message)\(s\)|^UNREADY ' "$1" 2>/dev/null | head -1)"
  printf '%s' "$(printf '%s' "$r" | tr -d ',' | tr -s ' ' | cut -c1-120)"
}

# streak_gate <errfile> — 0 means alert now, 1 means stay quiet this run.
#
# Gates ONLY `SOURCE FAILED <src>`, the fault that comes and goes on its own. `matched no parser`
# is a bank changing its email format: holding it back fixes nothing and delays the one fault
# that actually needs hands. Anything the two patterns do not recognise alerts immediately too —
# an unknown error is not a known-transient one, and failing open is the only safe default for a
# gate whose job is to stay silent.
#
# The gate is a RATE over the last SOURCE_FAIL_WINDOW runs, not a streak: see the constants
# above for the two counters that came before it and the outage ratio each one stayed silent for.
#
# Suppression is written into run.log's `reason=`, never left implicit. Silence that cannot be
# distinguished from health is the failure this whole file keeps re-learning: `reason=` itself
# exists because a suppressed alert took its explanation with it.
# record_run <source> <0|1> -- push one run's outcome onto that source's window.
#
# The whole state is one string of 0s and 1s per source, newest on the right, trimmed to the last
# SOURCE_FAIL_WINDOW runs. Same file-per-source layout as the counter it replaces, for the same
# reason: Wise and Trust go down independently, and one shared record lets two unrelated single
# blips add up to an alert neither of them earned.
#
# An all-clean window is no state at all, so the file is removed: a source that recovered and
# stayed recovered leaves nothing behind to trip over months later.
record_run() {
  local f="$HERE/.fail-window-$1" w
  w="$(cat "$f" 2>/dev/null)$2"
  # Guarded rather than a bare `${w: -$SOURCE_FAIL_WINDOW}`: bash returns the EMPTY string, not
  # the whole value, when a negative offset is longer than what it is slicing. Every window
  # shorter than SOURCE_FAIL_WINDOW -- which is every window for the first five runs of an
  # outage -- was therefore wiped on write, and the gate was silent on everything.
  [ "${#w}" -le "$SOURCE_FAIL_WINDOW" ] || w="${w: -$SOURCE_FAIL_WINDOW}"
  case "$w" in *1*) printf '%s' "$w" >"$f" ;; *) rm -f "$f" ;; esac
}

# A clean run is an outcome, not an absence of one, and every source being tracked has to record
# it — otherwise the window only ever moves on runs that failed, which is a streak counter again.
record_clean_run() {
  local f
  for f in "$HERE"/.fail-window-*; do
    [ -e "$f" ] || continue
    record_run "${f##*/.fail-window-}" 0
  done
}

streak_gate() {   # streak_gate <errfile>
  local failed src n f w
  grep -q 'matched no parser' "$1" 2>/dev/null && return 0
  failed="$(grep -oE 'SOURCE FAILED [a-z0-9-]+' "$1" 2>/dev/null | awk '{print $3}' | LC_ALL=C sort -u)"
  [ -n "$failed" ] || return 0

  # A source that came back this run records a clean run in its own window. It is not exempt just
  # because some OTHER source failed: a window that stops moving is a window that never forgets.
  # A here-string, not `printf | grep -q`: grep -q stops reading at a match, printf can then die on
  # SIGPIPE, and pipefail turns the match into a failure.
  for f in "$HERE"/.fail-window-*; do
    [ -e "$f" ] || continue
    src="${f##*/.fail-window-}"
    grep -qxF "$src" <<<"$failed" || record_run "$src" 0
  done

  # Every failing source is recorded before anything returns. An early return on the first one to
  # reach the threshold would leave the others' windows un-updated, so a second source failing
  # alongside a loud one would never climb to three and would never be reported.
  STREAK_NOTE=""
  local due=1
  for src in $failed; do
    record_run "$src" 1
    w="$(cat "$HERE/.fail-window-$src" 2>/dev/null)"
    n="${w//0/}"; n="${#n}"
    STREAK_NOTE="${STREAK_NOTE:+$STREAK_NOTE }$src=$n/$SOURCE_FAIL_ALERT_AFTER"
    [ "$n" -ge "$SOURCE_FAIL_ALERT_AFTER" ] && due=0
  done
  return $due
}

# config.env holds ACTUAL_MAIL_RECONCILED_THROUGH and the alert webhook, and is hand-edited on
# each reconciliation. It is kept out of the vault-rendered .env so bumping one date needs no
# vault write. Sourced at the top of this file, before anything reads a setting from it.

# alert <channel> <label> <errfile>
#
# Failures only — a clean run posts nothing, matching the existing webhook convention.
#
# "Failures only" was enough at one run a day. It is not enough at 18: one unparsed email
# sits inside the window and re-fires on every pass until it ages out, which turns a single
# thing to fix into a hundred-odd notifications and teaches you to ignore the channel. So an
# hourly run reports only what the previous run did not already report, while the sweep repeats
# what the top-up held. A standing failure costs one message a day, a new one arrives within the
# hour, and nothing is dropped.
#
# This budget is about REPEATS. It is not the streak gate below, which is about a first failure of
# a kind that usually fixes itself, and which the sweep does NOT bypass.
#
# Two things had to be right for that to hold, and the first version got both wrong.
#
# CHANNEL. There is one slot per channel, not one slot overall. A run can fail at extract
# AND at load, and with a single slot each call overwrote the other's fingerprint, so
# neither ever matched next time: a standing double failure sent two messages every hour,
# worse than the behaviour this replaced.
#
# SIGNATURE, not body. The fingerprint is taken over the error's shape with the counting
# lines stripped out, because Part 1 writes "N row(s), M ignored" to stderr on every run and
# N changes every time a transaction lands. Hashing the raw body meant the fingerprint moved
# whenever the feed was active, which is exactly when you least want the noise.
#
# The payload is built by python3 rather than printf, and this is not style. A real error
# body is multi-line, a raw newline is not legal inside a JSON string, so Discord answered
# 400 and `curl -s` said nothing: the one channel that reports failure was itself failing
# silently, and had been since the webhook was wired. The old `tr -d` was a hand-rolled
# escaper that stripped quotes and backticks and left the newlines that actually break it.
# The status code is checked too, so a rejected alert is recorded instead of lost — and does not
# count against the repeat budget, because a failure nobody received has not been reported.
#
# The optional fourth argument is a body this script composed from lines that are already safe to
# send (the `notice: ` lines), used as written instead of fail_reason's one cut line. Its fingerprint
# is then taken over the whole errfile, untrimmed, so no line of the set falls outside it.
alert() {
  [ -n "${ALERT_WEBHOOK_URL:-}" ] || return 0
  local body signature fingerprint slot payload code
  if [ -n "${4:-}" ]; then
    body="$4"
    signature="$(cat "$3")"
  else
    # The BODY is the curated reason, never the raw stderr. This goes to a third party that retains
    # it indefinitely, and the stderr it used to carry was whatever the two binaries -- and every
    # library beneath them -- chose to print. That was account digits and pot names until the loader
    # was fixed at the source, and in the general case it is the contents of any uncaught stack
    # trace. Auditing every message a dependency might emit is not a property that stays true, so
    # the shape is inverted: only text this script composed itself leaves the host.
    #
    # The FINGERPRINT still reads the full stderr. It never leaves the box, so precision there is
    # free, and taking it from the curated line instead would fold two distinct faults with the same
    # reason into one budget slot.
    body="$(fail_reason "$3")"
    # An uncaught exception's message is library text, not ours, and can name budget ids (an
    # account with no transfer payee throws with its id). run.log keeps the message. The webhook
    # gets the class only.
    if [[ "$body" =~ ^([A-Za-z]*Error)(\ \[[A-Z_]+\])?:\  ]]; then
      body="${BASH_REMATCH[1]} (uncaught, the message is in runs/run.log)"
    fi
    [ -n "$body" ] || body='no recognisable reason line'
    body="$body
(full output stays on the host, in runs/run.log and this run's stderr)"
    # UNREADY lines come and go with Gmail's timing, not with the fault, so they stay out too.
    # --bytes=, not `-c 1200`: on the host's GNU coreutils 9.12, `tail -c 1200` reading a pipe takes
    # 1200 as a FILE name and fails, so the signature was always empty and every fingerprint was the label.
    signature="$(grep -vE '^[0-9]+ (row|message)\(s\)|^UNREADY ' "$3" | tail --bytes=1200)"
  fi
  fingerprint="$(printf '%s %s' "$2" "$signature" | md5sum | cut -d' ' -f1)"
  slot="$HERE/.last-alert-$1"
  if [ "$SWEEP" != "1" ] && [ "$fingerprint" = "$(cat "$slot" 2>/dev/null)" ]; then
    return 0
  fi
  payload="$(python3 -c 'import json,sys; print(json.dumps({"content": "[ERROR] actual-mail %s\n```%s```" % (sys.argv[1], sys.argv[2])}))' "$2" "$body")"
  # -m 15. heartbeat() has always carried a timeout and this did not, so a webhook host that
  # accepts the connection and never answers hung the run indefinitely -- inside the flock and
  # before the trap fired, which then made every later run log "skipped" and, before the sentinel
  # landed, kept the watchdog quiet too.
  code="$(curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    -d "$payload" "$ALERT_WEBHOOK_URL")"
  # The slot is stamped HERE, on the way out of a delivery that was accepted, and not before the
  # curl. Stamping it first meant "reported" was recorded as soon as it was attempted: a revoked
  # webhook answers 401 forever, so run 1 stamped the slot, got 401 and wrote one REJECTED line,
  # and run 2 matched that fingerprint and returned before the curl. One line in run.log, then
  # permanent silence on a channel that was never delivering anything.
  case "$code" in
    2*) printf '%s' "$fingerprint" >"$slot" ;;
    *) printf '%s alert REJECTED http=%s label=%s\n' "$(date -Is)" "$code" "$2" >>"$RUNS/run.log" ;;
  esac
}

# forget_alerts <errfile> -- a clean run forgets the last failure on every channel, so the same
# error recurring next week is news again instead of a duplicate the hourly guard swallows.
#
# Drift is the exception. It rides on clean runs, and only the loader can say it has cleared, by
# printing `version ok:` after comparing. A quiet hour never reaches the loader, and a failed
# /info probe compares nothing, so neither may forget it, or the alert repeats every time a row
# arrives.
forget_alerts() {
  local f
  for f in "$HERE"/.last-alert-*; do
    [ -e "$f" ] || continue
    if [ "$f" = "$HERE/.last-alert-drift" ] && ! grep -q '^version ok:' "$1" 2>/dev/null; then
      continue
    fi
    # Same shape: a manifest that failed to save THIS run is still failing, however clean the rest.
    [ "$f" = "$HERE/.last-alert-manifest" ] && [ -n "${MANIFEST_NOTE:-}" ] && continue
    # And a message still without a Message-ID: it rides on a clean extract, so forgetting it here
    # would repeat the alert every hour instead of once an hour at most.
    [ "$f" = "$HERE/.last-alert-unready" ] && [ "${UNREADY_DUE:-0}" = "1" ] && continue
    # A notice rides on a clean run in the same way, so it is kept while this run still printed one.
    [ "$f" = "$HERE/.last-alert-notice" ] && [ "${NOTICE_DUE:-0}" = "1" ] && continue
    # And, like drift, only a tend that ran and succeeded can say its failure has cleared. A run that
    # wrote nothing never ran it.
    [ "$f" = "$HERE/.last-alert-tend" ] && { [ -z "${TEND:-}" ] || [ "$TEND" = "1" ]; } && continue
    rm -f "$f"
  done
}

# A startup failure that alert() can still speak about. Everything below this point can
# report itself; everything above it (a missing or unreadable config.env) cannot, because
# that is where the webhook comes from.
die() {
  echo "$1" >&2
  printf '%s\n' "$1" >"$ERR"
  alert start "cannot start" "$ERR"
  exit 2
}

# NOTE: both files are read by `docker run --env-file`, whose parser takes values
# LITERALLY — do NOT quote them here. That is the opposite of the local dev .env, which is
# read by `node --env-file` and MUST be quoted. See README.
[ -f "$HERE/.env" ]         || die "missing $HERE/.env"
[ -f "$HERE/mapping.json" ] || die "missing $HERE/mapping.json"

# The image runs as `node` (uid 1000), not root, and the loader writes the Actual cache into a bind
# mount. A cache the old root image wrote, or the mkdir above made, is root-owned and the loader
# cannot write it. ANY file not owned by 1000 is the test, not the directory's owner: a rollback to
# the root image writes root-owned files into a directory that is already 1000's. Under the lock,
# so no run is writing while ownership moves. The root image can still write everything after, so
# a rollback stays safe. Not root: the README's install step does this by hand.
IMAGE_UID=1000
if [ "$(id -u)" = "0" ] && [ -n "$(find "$HERE/cache" ! -uid "$IMAGE_UID" -print -quit)" ]; then
  chown -R "$IMAGE_UID:$IMAGE_UID" "$HERE/cache" \
    && [ -z "$(find "$HERE/cache" ! -uid "$IMAGE_UID" -print -quit)" ] \
    || die "could not hand $HERE/cache to uid $IMAGE_UID, which the image runs as"
fi
# Read-only mounted into the container, so uid 1000 has to be able to read it where it is.
# Linux checks exactly one class: the owner bits if the file is 1000's, else the group bits if its
# group is 1000, else the other bits. Each clause below only applies where that class is the one.
if [ -z "$(find "$HERE/mapping.json" \( -uid "$IMAGE_UID" -perm -u+r \) \
           -o \( ! -uid "$IMAGE_UID" -gid "$IMAGE_UID" -perm -g+r \) \
           -o \( ! -uid "$IMAGE_UID" ! -gid "$IMAGE_UID" -perm -o+r \))" ]; then
  die "$HERE/mapping.json is not readable by uid $IMAGE_UID, which the image runs as (chmod 644 it)"
fi

# Refuse to run on quoted values rather than fail later as "invalid credentials".
# `docker run --env-file` takes values literally, so KEY="secret" makes the quotes part of
# the secret. The error that produces is indistinguishable from a wrong password, and the
# opposite rule applies to `node --env-file` — so this is worth catching here, loudly.
# tend.env (optional) is held to the same rule: it is read only by `docker run --env-file`.
QUOTE_CHECKED=("$HERE/.env" "$HERE/config.env")
[ -f "$HERE/tend.env" ] && QUOTE_CHECKED+=("$HERE/tend.env")
for f in "${QUOTE_CHECKED[@]}"; do
  bad=$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=(".*"|'"'"'.*'"'"')$' "$f" | grep -oE '^[A-Za-z_][A-Za-z0-9_]*' | tr '\n' ' ')
  if [ -n "$bad" ]; then
    die "$f: remove the surrounding quotes from: $bad (docker --env-file keeps them as part of the value)"
  fi
done

docker_run() {
  # ACTUAL_MAIL_DRY_RUN is read by the LOADER, inside the container, and the container's whole
  # environment comes from the two --env-file arguments below. So `ACTUAL_MAIL_DRY_RUN=1
  # ./run.sh` set the variable in this shell and nowhere the loader could see it, and performed
  # a REAL run while the operator believed they were rehearsing — measured on 2026-08-28, four
  # rows into a live budget. On a money path that is the wrong direction to fail: the rehearsal
  # writes. Forwarded only when set, so cron is byte-for-byte unchanged. The detection further
  # down still reads the loader's own `^dry run:` line rather than this variable, because a
  # value set in config.env reaches the container without passing through here at all.
  local dry=()
  [ -n "${ACTUAL_MAIL_DRY_RUN:-}" ] && dry=(-e "ACTUAL_MAIL_DRY_RUN=$ACTUAL_MAIL_DRY_RUN")

  # The Actual server is a sibling container; reaching it by name needs its network.
  # Its externally-facing URL is not routable from inside a container.
  #
  # 10 minutes is an order of magnitude above a normal run. It is here so a hung IMAP
  # socket or a stalled pull cannot sit on the lock and mute every run until the sweep.
  # timeout exits 124, which reads as a failure and alerts like one.
  # -k 30: plain `timeout` sends SIGTERM and then waits forever if the process ignores it, so a
  # wedged docker CLI held the lock indefinitely. SIGKILL 30s later bounds it.
  timeout -k 30 600 docker run --rm -i \
    --network "${ACTUAL_MAIL_NETWORK:-bridge}" \
    --env-file "$HERE/.env" --env-file "$HERE/config.env" \
    -e ACTUAL_MAIL_MAPPING=/app/mapping.json \
    -e ACTUAL_DATA_DIR=/app/.actual-cache \
    ${dry[@]+"${dry[@]}"} \
    -v "$HERE/mapping.json:/app/mapping.json:ro" \
    -v "$HERE/cache:/app/.actual-cache" \
    "$@"
}

# tend.env holds the settings only the containers read: ACTUAL_MAIL_CLAIM_PAYER and
# ACTUAL_MAIL_CLAIMS_CATEGORY. They are names, and a name has spaces.
# config.env is SOURCED above, so `ACTUAL_MAIL_CLAIM_PAYER=Some Payer Ltd` there ran `Payer` as a
# command with the variable set for it alone. This file is never sourced: docker reads it, value
# taken literally, for the loader and tend only, the two legs that open the budget. Optional.
TEND_ENV=()
[ -f "$HERE/tend.env" ] && TEND_ENV=(--env-file "$HERE/tend.env")

# --- Part 3: actual-mail-tend ------------------------------------------------------------
# tend works on what is already in the budget: it files refunds, splits claim payouts and, on the
# sweep, checks the Wise balance (--balance). So it runs after a load that wrote or adopted
# something, and on every sweep whose extract succeeded, rows or none: the balance still needs
# checking, and a purchase categorised by hand since the last pass is still to file. A dry run runs
# it too, with ACTUAL_MAIL_DRY_RUN forwarded by docker_run, so the rehearsal shows its WOULD lines.
#
# Its failure is its own. The import already succeeded, so EXTRACT_RC, LOAD_RC, RUN_FAILED and the
# heartbeat are left alone and catch-up still counts the run as clean. `tend=1` in run.log and the
# `tend` channel say it. Its `notice: ` lines join the loader's in $ERR.notice.
#
# The balance check compares Actual with the Wise figure the sweep's own extract read
# (WISE_BALANCE_CENTS, Part 1), passed as ACTUAL_MAIL_WISE_BALANCE_CENTS. tend never fetches its
# own: a debit settling between the extract and a later fetch would read as a gap and be written off.
# No figure (the Wise source failed) passes nothing, and tend says the check could not be made.
run_tend() {
  local args=() env=() rc
  [ "$SWEEP" = "1" ] && args=(--balance)
  [ "$SWEEP" = "1" ] && [ -n "${WISE_BALANCE_CENTS:-}" ] \
    && env=(-e "ACTUAL_MAIL_WISE_BALANCE_CENTS=$WISE_BALANCE_CENTS")
  # stdout passes through like the loader's. stdin is closed: tend reads nothing from it.
  docker_run ${TEND_ENV[@]+"${TEND_ENV[@]}"} ${env[@]+"${env[@]}"} \
    --entrypoint node "$IMAGE" /app/bin/actual-mail-tend.js \
    ${args[@]+"${args[@]}"} </dev/null 2>"$ERR.tend"
  rc=$?
  cat "$ERR.tend" >&2
  # With the Wise source down, the balance could not be checked because of a fault already reported
  # on its own gated channel, so that one notice is dropped here: alerting it would bypass the
  # streak gate a resolver blip is held by, and add a second reason to run.log. Wise up but no
  # figure (an extract that printed no balance) keeps it: nothing else says so.
  if [ "${WISE_FAILED:-0}" = "1" ]; then
    grep -E '^notice: ' "$ERR.tend" | grep -vxF 'notice: Wise balance could not be checked' >>"$ERR.notice"
  else
    grep -E '^notice: ' "$ERR.tend" >>"$ERR.notice"
  fi
  if [ $rc -eq 0 ]; then
    TEND="$(grep -E '^tend: ' "$ERR.tend" | tail -1)"
  else
    TEND="1"
    REASON="${REASON:+$REASON | }tend: $(fail_reason "$ERR.tend")"
    alert tend "tend failed (rc=$rc), the import stands" "$ERR.tend"
  fi
  rm -f "$ERR.tend"
}

# send_notices -- one alert carrying every `notice: ` line this run printed, loader's and tend's.
#
# The lines are composed for this channel (a reason, never an amount or a row), so they are sent as
# written, one per line and de-duplicated, rather than through fail_reason, whose one 120-char line
# without commas cut a second notice off entirely. Capped at NOTICE_LINES_MAX with a closing count;
# the fingerprint covers the whole set, so a different notice anywhere in it is news within the hour
# and the same set is not repeated until the sweep. Information, not failure: the heartbeat stays
# up. Called on every exit path that follows the load, so a notice is never dropped by an exit.
NOTICE_LINES_MAX=10
send_notices() {
  [ -s "$ERR.notice" ] || return 0
  local body n
  NOTICE_DUE=1
  body="$(awk '!seen[$0]++' "$ERR.notice")"
  n="$(printf '%s\n' "$body" | wc -l)"
  if [ "$n" -gt "$NOTICE_LINES_MAX" ]; then
    body="$(printf '%s\n' "$body" | head -n "$NOTICE_LINES_MAX")
and $((n - NOTICE_LINES_MAX)) more"
  fi
  # run.log keeps the first and the count, on its one line.
  REASON="${REASON:+$REASON | }$(printf '%s\n' "$body" | head -n 1 | tr -d ',' | cut -c1-120)"
  [ "$n" -gt 1 ] && REASON="$REASON (+$((n - 1)) more)"
  alert notice "notice" "$ERR.notice" "$body"
}

# --- Part 1: mail + Wise -> rows -------------------------------------------------------
# The sweep's 7-day window is generous against the reconciliation floor, which is what
# actually decides what gets written. The hourly window is 1 day because it only has to
# catch what landed since the last pass — anything it misses the sweep re-covers, so a
# failed hourly run costs latency and nothing else. Rows are archived before Part 2 sees
# them, so "why did this row appear" stays answerable after the fact.
#
# Written to a temp file and moved into place only if it produced something. Redirecting
# straight at $OUT truncated the archive before the command even ran, so a re-run that
# failed early (docker down, image missing) destroyed that day's only complete record of
# what was extracted — while the comment above claimed the archive was there to answer
# exactly that question afterwards.
#
# The sweep also reaches Wise alone back 60 days (ACTUAL_MAIL_WISE_WINDOW_DAYS), so a Wise row the
# feed once dropped is imported on the next sweep. Dedupe makes the overlap free. Mail keeps the
# run's own window.
TMPOUT="$(mktemp)"
WISE_SINCE=()
[ "$SWEEP" = "1" ] && WISE_SINCE=(--wise-since "$(date -d "${ACTUAL_MAIL_WISE_WINDOW_DAYS:-60} days ago" +%F)")
docker_run "$IMAGE" --since "$(date -d "$WINDOW_DAYS days ago" +%F)" --format jsonl --source all \
  ${WISE_SINCE[@]+"${WISE_SINCE[@]}"} >"$TMPOUT" 2>"$ERR"
EXTRACT_RC=$?
# The extract prints `WISE_BALANCE_CENTS <n>`, the SGD end balance of the Wise statement it read,
# only when its Wise source succeeded. The sweep keeps it for tend's balance check (Part 3). Every
# run then takes the line out of $ERR: it is a value, and $ERR feeds the alert body and its
# fingerprint, which a balance that moves every run would make news every hour.
WISE_BALANCE_CENTS=""
[ "$SWEEP" = "1" ] \
  && WISE_BALANCE_CENTS="$(grep -E '^WISE_BALANCE_CENTS -?[0-9]+$' "$ERR" | tail -1 | cut -d' ' -f2)"
sed -i '/^WISE_BALANCE_CENTS /d' "$ERR"
# Whether the Wise source itself failed this run. That failure has its own channel, the extract
# alert behind the streak gate, so tend's could-not-check notice would only repeat it ungated.
WISE_FAILED=0
grep -q '^SOURCE FAILED wise' "$ERR" 2>/dev/null && WISE_FAILED=1
# PRODUCED records whether THIS run extracted anything, which is not the same question as
# "does $OUT exist". $OUT is shared by every hourly run of the day, so a run that extracted
# nothing used to find the previous run's archive still sitting there, load it again, and copy
# that run's import counts into its own log line and heartbeat. The dedupe made the write
# harmless; the damage was to the one field that exists to tell a healthy run from one silently
# discarding everything.
PRODUCED=0
RUN_FAILED=0
# Retention. The archives are plaintext transaction history, one or two files a day, and were
# never pruned. 400 days keeps a year of "why did this row appear" plus margin, well past the 45
# days catch-up can reach. Sweep only, and only once today's archive is in place, so a failed
# extract never leaves the directory emptier than it found it. Logs are not archives and stay.
RUNS_KEEP_DAYS=400
if [ -s "$TMPOUT" ]; then
  if mv "$TMPOUT" "$OUT"; then
    PRODUCED=1
    if [ "$SWEEP" = "1" ] && ! find "$RUNS" -maxdepth 2 -type f \( -name '*.jsonl' -o -name '*.ids' \) \
         -mtime +"$RUNS_KEEP_DAYS" -delete 2>/dev/null; then
      # A note, not REASON: the extract-failure handling below assigns REASON outright.
      PRUNE_NOTE="retention: pruning runs/ failed"
    fi
  else
    # A failed move used to leave PRODUCED=1 anyway, so the loader read whatever archive was
    # already at $OUT (an earlier run's), the run exited 0 and catch-up moved on. Fail instead,
    # and keep the fresh extraction where a person can load it by hand.
    RUN_FAILED=1
    REASON="${REASON:+$REASON | }archive: could not move the extraction into runs/, kept at $TMPOUT"
    printf 'could not move the extraction into runs/. Nothing was loaded. The rows are kept on the host.\n' >"$ERR"
    alert archive "could not archive the extraction, nothing loaded" "$ERR"
    exit 2
  fi
else
  rm -f "$TMPOUT"
fi

# The unparsed record (why it exists: the comment inside the failure block below) also takes
# `UNREADY uid=<uid>`, a message Gmail served before its Message-ID was in place and skipped this
# run. Part 1 exits 0 for that, so the capture sits outside the failure block. UNPARSED stays gated
# on a non-zero exit, the only time Part 1 prints it.
UNPARSED_PAT='^UNREADY '
[ $EXTRACT_RC -ne 0 ] && UNPARSED_PAT="UNPARSED|matched no parser|$UNPARSED_PAT"
if grep -qE "$UNPARSED_PAT" "$ERR" 2>/dev/null; then
  grep -E "$UNPARSED_PAT" "$ERR" \
    | sed "s/^/$(date -Is) /" >>"$RUNS/unparsed.log"
fi

# Part 1 writes its good rows before setting a non-zero code, so an unrecognised email
# must be shouted about WITHOUT discarding the batch that parsed correctly.
#
# The label deliberately does NOT say "unparsed mail". Part 1 exits non-zero for an
# unrecognised email OR for a source it could not reach at all (SOURCE FAILED), and calling
# every one of them a mail-format problem sent us hunting the wrong thing on 2026-07-29.
# The body below the label says which it was.
if [ $EXTRACT_RC -ne 0 ]; then
  # Captured here, where $ERR still holds Part 1's stderr. Part 2 reuses the same file, so by
  # the time the exit trap runs the reason is gone — which is precisely how it went unrecorded.
  REASON="extract: $(fail_reason "$ERR")"
  DETAIL="$(fail_detail "$ERR")"
  # `reason=` records the CLASS of fault, and deliberately so: it is one field on a one-line
  # record, stripped of commas and cut at 120 chars. For a bank redesign that class is the
  # constant string `matched no parser`, so the only question a recurrence asks -- WHICH message --
  # had no answer anywhere on the host. cli.js writes `UNPARSED <message-id> [note]` to stderr,
  # run.sh passes stderr to the host's stderr, and cron discards it. The row archive keeps what
  # parsed; nothing kept what did not. So on 2026-07-29 the system correctly reported "something
  # is wrong", the condition evaporated two minutes later, and it was unreconstructable.
  #
  # Written BEFORE the streak gate, because a suppressed alert is exactly when the record matters
  # most: the gate's whole purpose is to stay quiet, and quiet used to mean forgotten too.
  #
  # What lands here is the message-id, NOT the subject: cli.js never prints a subject, because a
  # bank alert's subject carries the amount and often the merchant (RUNBOOK, "A new unparsed
  # format"). The id is enough to fetch the message by hand and is the reason this is a fix rather
  # than a second copy of the alert. Host-side either way -- alert() sends the curated reason and
  # never the stderr behind it.
  #
  # The write itself is just above this block, before the streak gate.
  if streak_gate "$ERR"; then
    alert extract "extract exited $EXTRACT_RC (see below)" "$ERR"
  else
    # The run still failed and still says so here and in its exit code. Only the notification
    # waits, so a blip costs a log line instead of a message.
    REASON="$REASON quiet[$STREAK_NOTE]"
  fi
fi

# A message without a Message-ID yet (UNREADY above) is skipped and fetched again next run, which
# is normally the end of it: Gmail filled the header in within a minute on 2026-12-07. One that
# stays unready never reaches the budget and fails nothing, so it is counted here per uid, and a
# third run in a row alerts. A uid not seen this run has settled or left the window, so its count
# goes. The alert body is this script's own line: the uid stays on the host, in unparsed.log.
# The match reads a here-string for the reason given in streak_gate: a lost match here deletes the
# count of a message that is still stuck.
UNREADY_ALERT_AFTER=3
UNREADY_SEEN="$(grep -oE '^UNREADY uid=[0-9]+' "$ERR" 2>/dev/null | cut -d= -f2 | LC_ALL=C sort -u)"
for f in "$HERE"/.unready-*; do
  [ -e "$f" ] || continue
  grep -qxF "${f##*/.unready-}" <<<"$UNREADY_SEEN" || rm -f "$f"
done
UNREADY_DUE=0
UNREADY_DUE_UIDS=""
for uid in $UNREADY_SEEN; do
  n=$(( $(cat "$HERE/.unready-$uid" 2>/dev/null || echo 0) + 1 ))
  printf '%s' "$n" >"$HERE/.unready-$uid"
  [ "$n" -ge "$UNREADY_ALERT_AFTER" ] && { UNREADY_DUE=1; UNREADY_DUE_UIDS="$UNREADY_DUE_UIDS $uid"; }
done
if [ "$UNREADY_DUE" = "1" ]; then
  REASON="${REASON:+$REASON | }unready: a message has had no Message-ID for $UNREADY_ALERT_AFTER runs"
  # The second line names the due uids. alert() sends only the first line (fail_reason), but its
  # fingerprint reads the whole file, so a different stuck message is news while the same one
  # stays deduped. One shared fingerprint swallowed a second message due the run after the first.
  printf 'a mail message has had no Message-ID for %s runs\ndue:%s\n' \
    "$UNREADY_ALERT_AFTER" "$UNREADY_DUE_UIDS" >"$ERR.unready"
  alert unready "a mail message has no Message-ID" "$ERR.unready"
  rm -f "$ERR.unready"
fi

if [ "$PRODUCED" -eq 0 ]; then
  echo "no rows extracted; nothing to load" >&2
  # A clean run forgets, even a clean run with nothing in it: on a quiet night the reset
  # would otherwise never fire and a resolved fault would stay suppressed until the sweep.
  [ $EXTRACT_RC -eq 0 ] && { forget_alerts "$ERR"; record_clean_run; }

  # A SWEEP that extracts nothing is an anomaly, not a state. The hourly top-up finding nothing
  # is ordinary -- most hours have no transactions -- but a 7-day window with zero rows means
  # either a genuinely dead week or, far more likely, that nothing is reaching the mailbox
  # search at all: the bank changed its sender address, a mail rule moved the alerts, or
  # IMAP_MAILBOX was renamed. None of those fail. Every one of them looks exactly like a quiet
  # week, logs a byte-identical line, and used to beat the heartbeat UP.
  #
  # This is the one place the tool watches for NOTHING HAPPENING rather than for something
  # going wrong, which is the whole class it was previously blind to.
  if [ "$SWEEP" = "1" ] && [ $EXTRACT_RC -eq 0 ]; then
    REASON="${REASON:+$REASON | }sweep found no rows in ${WINDOW_DAYS}d"
    printf 'a %s-day sweep extracted no rows at all.\n\nThat is either a genuinely empty period or the mail is no longer reaching the search: a changed sender address, a mail rule, or a renamed IMAP_MAILBOX. None of those fail on their own.\n' \
      "$WINDOW_DAYS" >"$ERR"
    alert sweep "sweep found nothing in ${WINDOW_DAYS} days" "$ERR"
    # A flag, not a direct heartbeat call: log_run owns the single beat per run, and beating down
    # here would be immediately overwritten by the trap's `up` on the way out.
    SWEEP_EMPTY=1
    # Not a non-zero exit: nothing is broken, and failing the run would make `extract=0` mean
    # two different things. The alert and the down-beat are the signal.
    #
    # No rows to load, but the sweep's balance check and filing pass still run (Part 3).
    : >"$ERR.notice"
    run_tend
    send_notices
  fi
  exit $EXTRACT_RC
fi

# --- Part 2: rows -> Actual ------------------------------------------------------------
LOADOUT="$(mktemp)"
docker_run ${TEND_ENV[@]+"${TEND_ENV[@]}"} --entrypoint node "$IMAGE" /app/bin/actual-mail-load.js \
  <"$OUT" >"$LOADOUT" 2>"$ERR"
LOAD_RC=$?
# The loader's `notice: ` lines, taken now, before any exit below can drop them. Every exit from
# here on calls send_notices; tend's lines are added to the same file.
grep -E '^notice: ' "$ERR" >"$ERR.notice"
# The loader names each transaction it wrote as `WROTE <date> <imported_id>`. Those lines are this
# run's manifest, the input actual-mail-undo needs: the archive cannot serve, because it also holds
# rows earlier runs wrote. Saved before LOAD_RC is looked at, because a load that failed partway
# wrote something too, and that is the run most likely to need undoing. The rest of the loader's
# stdout passes through as before.
if grep -q '^WROTE ' "$LOADOUT"; then
  if ! { mkdir -p "$RUNS/written" \
         && grep '^WROTE ' "$LOADOUT" | cut -c7- >"$RUNS/written/$(date +%Y-%m-%dT%H%M%S).ids"; } 2>/dev/null; then
    # The load still happened, so the run is not failed for this. But a missing record of what it
    # wrote has to be said, never left as a quiet gap in runs/written.
    MANIFEST_NOTE="manifest: could not save what this run wrote under runs/written"
    printf 'could not save this run'"'"'s record of what it wrote under runs/written.\n' >"$ERR.manifest"
    alert manifest "could not save the record of what this run wrote" "$ERR.manifest"
    rm -f "$ERR.manifest"
  fi
fi
grep -v '^WROTE ' "$LOADOUT"
rm -f "$LOADOUT"

if [ $LOAD_RC -ne 0 ]; then
  # Same blindness on this stage, so the same capture. An extract reason already set is kept:
  # a run can fail at both, and "which one" is the whole point of the field.
  REASON="${REASON:+$REASON | }load: $(fail_reason "$ERR")"
  alert load "load failed (rc=$LOAD_RC)" "$ERR"
  cat "$ERR" >&2
  send_notices
  exit $LOAD_RC
fi

cat "$ERR" >&2          # the loader reports its counts on stderr on success too

# A loader that exits 0 has not necessarily WRITTEN anything. ACTUAL_MAIL_DRY_RUN=1 prints
# `dry run: N row(s) would be written, nothing written` and exits clean, and that setting is one
# line in the file the README tells you to copy — so leaving it behind after a rehearsal stops
# every write while extract=0 load=0 and a green heartbeat say the feed is fine. It is the exact
# shape of the failure this script keeps re-learning: nothing broken, nothing happening, nothing
# said. The loader's own line is the only place that fact exists, so it is read here rather than
# inferred from a setting run.sh does not otherwise know about.
if grep -q '^dry run:' "$ERR"; then
  REASON="${REASON:+$REASON | }load: ACTUAL_MAIL_DRY_RUN is set, nothing was written"
  DRY_RUN_HELD=1
  alert load "ACTUAL_MAIL_DRY_RUN=1 is set — nothing is being written to the budget" "$ERR"
  # Non-zero, unlike the sweep-empty guard: that one reports a period with no transactions in it,
  # this one reports a deployment that is not doing its job at all. The exit waits until tend has
  # rehearsed too (below).
fi

if [ "$DRY_RUN_HELD" = "0" ]; then
  # Carried into run.log by the exit trap. "extract=0 load=0" alone cannot tell a healthy run
  # apart from one where a stale reconciliation floor silently discarded everything.
  COUNTS="$(grep -E '^imported ' "$ERR" | tail -1)"

  # The Actual server is ahead of this image's client (src/load/version.js). Loads still work until
  # a newer client migrates the budget, so the heartbeat stays up and the run is not failed. The
  # warning is the only window to rebuild before the outage, so it alerts, once an hour at most like
  # any standing fault, and again at every sweep.
  DRIFT=0
  if grep -q '^version drift:' "$ERR"; then
    DRIFT=1
    grep -m1 '^version drift:' "$ERR" >"$ERR.drift"
    REASON="${REASON:+$REASON | }drift: $(fail_reason "$ERR.drift")"
    alert drift "the Actual server is newer than this image's client" "$ERR.drift"
    rm -f "$ERR.drift"
  fi
fi

# Part 3 (run_tend, above). The loader's last count line decides: `imported N` or `N adopted` with N
# above 0, or on a dry run `dry run: N row(s) would be written`, or the sweep.
LOAD_LINE="$(grep -E '^(imported|dry run:) ' "$ERR" | tail -1)"
if grep -qE '^(imported|dry run:) [1-9]|[1-9][0-9]* adopted' <<<"$LOAD_LINE" || [ "$SWEEP" = "1" ]; then
  run_tend
fi
send_notices

[ "$DRY_RUN_HELD" = "1" ] && exit 2

[ $EXTRACT_RC -eq 0 ] && { forget_alerts "$ERR"; record_clean_run; }
exit $EXTRACT_RC
