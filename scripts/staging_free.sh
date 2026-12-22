#!/usr/bin/env bash
# Free staging path: loopback v2 server + Serveo SSH HTTPS tunnel (no account).
# Requires ssh and a separate staging workspace plus 0600 env.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$#" -ne 2 ]; then
  echo 'Usage: bash scripts/staging_free.sh ABS_STAGING_ENV ABS_STAGING_WORKSPACE' >&2
  exit 2
fi
ENVFILE="$1"; WORKSPACE="$2"; PORT="${PILOT_STAGING_PORT:-15871}"
if [ ! -f "$ENVFILE" ] || [ ! -d "$WORKSPACE" ]; then echo 'env file or staging workspace missing' >&2; exit 2; fi
if ! command -v ssh >/dev/null 2>&1; then echo 'ssh is not installed' >&2; exit 2; fi
if [ "$(stat -f '%Lp' "$ENVFILE" 2>/dev/null || stat -c '%a' "$ENVFILE")" != '600' ]; then echo 'env file must be chmod 600' >&2; exit 2; fi
PILOT_TUNNEL=1 node scripts/pilot.ts serve "$WORKSPACE" --mode staging --port "$PORT" --env "$ENVFILE" > .staging-server.log 2>&1 &
SERVER=$!
TUNNEL=''
cleanup() { [ -n "$TUNNEL" ] && kill "$TUNNEL" 2>/dev/null || true; kill "$SERVER" 2>/dev/null || true; rm -f .staging-server.log .staging-tunnel.log; }
trap cleanup EXIT INT TERM
for _ in $(seq 1 80); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.1; done
if ! curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then cat .staging-server.log >&2; exit 1; fi
ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R "80:localhost:$PORT" serveo.net > .staging-tunnel.log 2>&1 &
TUNNEL=$!
URL=''
for _ in $(seq 1 150); do
  URL="$(grep -Eo 'https://[a-z0-9.-]+\.serveousercontent\.com' .staging-tunnel.log | head -1 || true)"
  [ -n "$URL" ] && break
  sleep 0.2
done
if [ -z "$URL" ]; then cat .staging-tunnel.log >&2; exit 1; fi
printf '\nTemporary free HTTPS staging URL: %s\nCustomer form: %s/\nStaff sign-in:  %s/staff/login\n' "$URL" "$URL" "$URL"
printf 'A free Serveo browser warning may appear; choose Continue to Site. Use only the allowlisted test mailbox. Ctrl+C stops the tunnel and server. The URL is temporary and has no edge bot service.\n\n'
wait "$SERVER"
