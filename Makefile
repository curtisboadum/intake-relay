SHELL := /bin/bash
.PHONY: verify contract workflow-check smoke-ollama

verify:
	bash scripts/verify.sh

contract:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools node --test tests/contract.test.ts tests/contract-negative.test.ts

workflow-check:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/generate_workflow_contract.mjs --check

smoke-ollama:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools ALLOW_REAL_MODEL=1 node scripts/smoke_ollama.ts

.PHONY: benchmark benchmark-ollama
benchmark:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/benchmark.ts
benchmark-ollama:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools ALLOW_REAL_MODEL=1 node scripts/benchmark.ts --ollama

.PHONY: demo smoke-n8n
demo:
	node scripts/n8n_demo.ts demo
smoke-n8n:
	bash scripts/n8n_smoke.sh
