#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Library/Developer/CommandLineTools}"
node --test tests/contract.test.ts tests/contract-negative.test.ts
node scripts/generate_workflow_contract.mjs --check
