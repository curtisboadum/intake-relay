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

# Office targets read DATA_DIR and PROFILE from the environment. Each value is
# passed to the shell quoted and is never expanded by make itself. DATA_DIR is
# required. PROFILE defaults to the absolute repository template.
.PHONY: office-init office-desk office-serve office-form office-check
office-init:
	@: "$${DATA_DIR:?DATA_DIR is required, export it or pass it to make}"
	@PROFILE="$${PROFILE:-$$PWD/config/alder-pine.json}"; \
	node scripts/business.ts init "$$DATA_DIR" "$$PROFILE"

office-desk:
	@: "$${DATA_DIR:?DATA_DIR is required, export it or pass it to make}"
	@node scripts/business.ts desk "$$DATA_DIR"

office-serve:
	@: "$${DATA_DIR:?DATA_DIR is required, export it or pass it to make}"
	@node scripts/business.ts serve "$$DATA_DIR"

office-form:
	@: "$${DATA_DIR:?DATA_DIR is required, export it or pass it to make}"
	@node scripts/customer-site.ts "$$DATA_DIR"

office-check:
	@: "$${DATA_DIR:?DATA_DIR is required, export it or pass it to make}"
	@node scripts/office-storage.ts check "$$DATA_DIR"

.PHONY: verify-browser v2-load-smoke
verify-browser:
	npx playwright test --config=playwright.config.ts

v2-load-smoke:
	node scripts/load_smoke.ts --requests 120 --concurrency 12

.PHONY: v2-demo
v2-demo:
	bash scripts/demo_v2.sh
