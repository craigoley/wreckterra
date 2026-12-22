#!/usr/bin/env bash
# Probe the live site. Prints one line per check; exits 1 when any check still fails after its retries.
# Usage: scripts/live-check.sh [base-url]
set -u
BASE="${1:-https://wreckterra.vercel.app}"
TRIES="${LIVE_CHECK_TRIES:-3}"
WAIT="${LIVE_CHECK_WAIT_SECONDS:-20}"
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
failed=0

# check <name> <path> <command that reads the response body on stdin and succeeds when it is right>
check() {
  local name="$1" path="$2" code why i
  shift 2
  for ((i = 1; i <= TRIES; i++)); do
    if ! code="$(curl -sS -L --max-time 20 -o "$body" -w '%{http_code}' "$BASE$path" 2>/dev/null)"; then
      why="the transfer did not finish (HTTP $code)"
    elif [[ "$code" != 200 ]]; then
      why="HTTP $code"
    elif ! "$@" < "$body" > /dev/null 2>&1; then
      why="HTTP 200 with the wrong content"
    else
      echo "ok: $name ($path)"
      return
    fi
    ((i < TRIES)) && sleep "$WAIT"
  done
  echo "FAILED: $name ($path): $why, $TRIES tries"
  failed=1
}


# is_script: the body holds something, and it is not the HTML page that a single-page host serves for a missing file
is_script() { local start; start="$(head -c 200 | tr -d '\0')"; [[ -n "$start" ]] && ! grep -qiE '<!doctype|<html' <<<"$start"; }

check "home page" "/" grep -q "Wreckterra"
# The home page names its script, and the address carries a build hash, so read it from the page.
# $body still holds the page that the check above fetched, with its retries, so nothing here can fail on its own.
script="$(grep -oE '<script[^>]+type="module"[^>]+src="[^"]+"' "$body" | head -1 | sed -E 's/.*src="([^"]+)"/\1/')"
check "game script" "${script:-/no-script-on-the-home-page}" is_script

exit "$failed"
