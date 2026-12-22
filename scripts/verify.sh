#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$(uname)" = 'Darwin' ] && [ -d /Library/Developer/CommandLineTools ] && [ -z "${DEVELOPER_DIR:-}" ]; then
  export DEVELOPER_DIR=/Library/Developer/CommandLineTools
fi
node --test tests/*.test.ts
node scripts/generate_workflow_contract.mjs --check
node scripts/generate_n8n_workflows.mjs --check
node scripts/repository_check.mjs
node scripts/mutation_check.ts
node scripts/metrics_page.mjs --check
node scripts/build_engineering.mjs --check
