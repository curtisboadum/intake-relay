SHELL := /bin/bash
.PHONY: verify contract workflow-check

verify:
	bash scripts/verify.sh

contract:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools node --test tests/contract.test.ts tests/contract-negative.test.ts

workflow-check:
	DEVELOPER_DIR=/Library/Developer/CommandLineTools node scripts/generate_workflow_contract.mjs --check
