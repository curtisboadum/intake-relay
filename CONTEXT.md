# Intake Relay context

## Inputs

Synthetic enquiries from a website form, email or partner webhook, with optional PDF attachments, plus approval decisions, delivery records and model-output samples. Every example is fictional. No real customer data enters this repository.

## Process

The pipeline is contract-validated intake, extraction and classification, deterministic scoring and routing, a persisted draft, human approval where required, simulated test-mode delivery and local CRM sync. It runs on one host and binds only to loopback.

Rules extraction is the default. An optional local `qwen3:4b` model through Ollama can add advisory classification when `ALLOW_REAL_MODEL=1` is set outside CI. The model never decides score, approval, routing or permissions.

The n8n workflow coordinates intake and waits for an approval decision. The gateway serves the local demo, holds approval tokens in memory and keeps the n8n Wait URL server-side. Delivery is a durable outbox with exclusive claims and reconciliation. CRM sync is a dry run against local SQLite, with an optional signed localhost test connector.

Stage detail lives in `01_contract/`, `02_ingest/`, `03_process/`, `04_deliver/` and `05_exceptions/`.

## Outputs

- `01_contract/intake.state.json` for canonical states, events, transitions, guards, field policy and limits.
- `workflows/contract.fragment.json` and the two n8n workflow JSON files, with parity checks.
- `src/contract.ts` for the reusable validator.
- `src/state.ts`, `src/outbox.ts`, `src/approval.ts`, `src/extract.ts` and `src/score.ts` for the pipeline.
- `src/server.ts` for the loopback relay HTTP API and `src/gateway.ts` for the demo bridge.
- `src/adapters/` for email, PDF, rules, Ollama, delivery simulator, CRM sync and signed posts.
- Valid and invalid fixtures, with red and green transcripts in `docs/evidence/`.
- `docs/security.md` for the security model and `docs/runbook.md` for operator procedures.

## Check

Run `make verify` from the repository root. It is offline and needs Node 26 plus Poppler `pdftotext` for PDF fixtures. The local demo is `make demo` and the n8n smoke check is `make smoke-n8n` after the pinned package is cached.
