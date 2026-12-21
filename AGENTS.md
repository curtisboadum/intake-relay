# AGENTS.md

Intake Relay is a local-first enquiry intake pipeline. This repository currently contains the IR-01 contract layer only; runtime services arrive in later tasks.

## Scope

- Work only in this repository. No global changes, no remote operations.
- No live sends, external network calls, secrets, auth changes or real customer data.
- Synthetic data only. The canonical example is Jordan Miles at Alder & Pine Home Services, a UK plumbing/heating business: `jordan.miles@example.test` and `+447700900101`. Email and website are separate fields; never invent a live domain.

## Layout

- `01_contract/` canonical state contract and its context.
- `02_ingest/` `03_process/` `04_deliver/` `05_exceptions/` ICM stage contracts.
- `src/contract.ts` reusable validator.
- `fixtures/valid/` and `fixtures/invalid/` contract fixtures.
- `workflows/contract.fragment.json` generated contract block for n8n.
- `tests/` contract and adversarial contract tests.
- `docs/evidence/` real test transcripts.

## Commands

- `make verify` offline acceptance: both test files plus fragment parity.
- `make contract` contract tests only.
- `make workflow-check` regenerate check for the workflow fragment.

## Rules

- The contract is the source of truth. Edit `01_contract/intake.state.json`, then regenerate the fragment; never hand-edit `workflows/contract.fragment.json`.
- Tests are the specification. Do not weaken a failing test to get green.
- No scaffold placeholders in published claims. Record only observed results in `EVIDENCE.md`.
- Use Node 26 native TypeScript, `node:test` and `node:sqlite`. Offline verify must not rely on external packages.
- Keep the tree clean and commit locally when a task is complete.
