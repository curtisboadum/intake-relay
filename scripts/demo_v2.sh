#!/usr/bin/env bash
# One-command local v2 demo. Creates a private temporary workspace, uses a
# synthetic business profile and removes the workspace when the server exits.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Library/Developer/CommandLineTools}"
if [ ! -d "$DEVELOPER_DIR" ]; then unset DEVELOPER_DIR; fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/intake-relay-v2-demo.XXXXXX")"
chmod 700 "$WORK"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT INT TERM
PASS="$(node -e "process.stdout.write(require('node:crypto').randomBytes(18).toString('base64url'))")"
HASH="$(printf '%s' "$PASS" | node scripts/pilot.ts hash-password)"
ENVFILE="$WORK/pilot.env"
printf 'PILOT_STAFF_PASSWORD_HASH=%s\n' "$HASH" > "$ENVFILE"
chmod 600 "$ENVFILE"
node scripts/pilot.ts init "$WORK/workspace" config/pilot-alder-pine.json >/dev/null
PORT="${PILOT_DEMO_PORT:-15870}"
printf '\nIntake Relay v2 local demo\n'
printf 'Customer form: http://127.0.0.1:%s/\n' "$PORT"
printf 'Staff inbox:   http://127.0.0.1:%s/staff/login\n' "$PORT"
printf 'Temporary staff password: %s\n' "$PASS"
printf 'Use fictional .test email addresses. Ctrl+C removes the temporary workspace.\n\n'
node scripts/pilot.ts serve "$WORK/workspace" --port "$PORT" --env "$ENVFILE"
