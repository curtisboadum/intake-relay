# AGENTS.md

Intake Relay is a local-first enquiry intake pipeline for one host in test mode. It contains the canonical state contract, the runtime relay, the n8n workflow pair, a loopback demo gateway, offline verification and operator documentation.

## Scope

- Work only in this repository. No global changes, no remote operations.
- No live sends, external network calls, secrets, auth changes or real customer data.
- Synthetic data only. The canonical example is Jordan Miles at Alder & Pine Home Services, a UK plumbing/heating business: `jordan.miles@example.test` and `+447700900101`. Email and website are separate fields; never invent a live domain.

## Layout

- `01_contract/` canonical state contract and its context.
- `02_ingest/` `03_process/` `04_deliver/` `05_exceptions/` ICM stage contracts.
- `src/contract.ts` reusable validator, `src/state.ts` relay state machine, `src/outbox.ts` delivery, `src/approval.ts` tokens, `src/extract.ts` extraction, `src/score.ts` scoring and `src/metrics.ts` aggregates.
- `src/server.ts` loopback relay API, `src/gateway.ts` demo bridge and `src/adapters/` email, PDF, rules, Ollama, signed posts, delivery simulator and CRM sync.
- `fixtures/` synthetic enquiries, emails, PDFs and invalid contract cases.
- `workflows/intake-relay.json` and `workflows/intake-errors.json` importable n8n workflows. `workflows/contract.fragment.json` is generated.
- `demo/` local form assets, `docs/` operator documentation and evidence, `tests/` the specification and `scripts/` verification, benchmark, n8n and demo tooling.

## Commands

- `make verify` offline acceptance: test suites, workflow parity, mutation checks and metrics page check.
- `make contract` contract tests only.
- `make workflow-check` regenerate check for the workflow fragment.
- `make demo` local demo on `http://127.0.0.1:15860/`.
- `make smoke-n8n` local n8n smoke check after the pinned package is cached.
- `make smoke-ollama` optional local model smoke check with `qwen3:4b`.
- `make smoke-follow-up-desk` signed loopback CRM receiver checks.
- `make benchmark` offline rules benchmark and `make benchmark-ollama` local model benchmark.

## Rules

- The contract is the source of truth. Edit `01_contract/intake.state.json`, then regenerate the fragment; never hand-edit `workflows/contract.fragment.json`.
- Tests are the specification. Do not weaken a failing test to get green.
- No scaffold placeholders in published claims. Record only observed results in `EVIDENCE.md`.
- Use Node 26 native TypeScript, `node:test` and `node:sqlite`. Offline verify must not rely on external packages.
- Keep the tree clean and commit locally when a task is complete.
