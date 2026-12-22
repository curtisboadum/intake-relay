SHELL := /bin/bash
ifeq ($(shell uname),Darwin)
  ifneq (,$(wildcard /Library/Developer/CommandLineTools))
    ifndef DEVELOPER_DIR
      export DEVELOPER_DIR=/Library/Developer/CommandLineTools
    endif
  endif
endif
.PHONY: verify contract workflow-check smoke-ollama smoke-follow-up-desk

verify:
	bash scripts/verify.sh

contract:
	node --test tests/contract.test.ts tests/contract-negative.test.ts

workflow-check:
	node scripts/generate_workflow_contract.mjs --check

smoke-ollama:
	ALLOW_REAL_MODEL=1 node scripts/smoke_ollama.ts

smoke-follow-up-desk:
	@echo "follow-up desk smoke: signed loopback contract receiver only (no vendor or sibling deployment), 16 checks"
	node --test tests/crm-sync.test.ts

.PHONY: benchmark benchmark-ollama
benchmark:
	node scripts/benchmark.ts
benchmark-ollama:
	ALLOW_REAL_MODEL=1 node scripts/benchmark.ts --ollama

.PHONY: demo smoke-n8n
demo:
	node scripts/n8n_demo.ts demo
smoke-n8n:
	bash scripts/n8n_smoke.sh
