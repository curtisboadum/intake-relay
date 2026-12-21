# Intake Relay context

## Inputs

Synthetic enquiries from a website form, email or partner webhook, plus approval, delivery and model-output samples. All examples are fictional; no real customer data enters this repository.

## Process

The pipeline is contract-validated intake, extraction and classification, deterministic scoring, human approval where required, test-mode delivery and CRM sync. IR-01 establishes the state contract, reusable validator, fixtures and generated n8n contract fragment. IR-04 segment A adds rules-first extraction, exact intent labels and the bounded, opt-in local model adapter. IR-04 also adds the offline email adapter in `02_ingest/email.md`, which converts synthetic inbound mail with one bounded PDF attachment into a validated envelope.

## Outputs

- `01_contract/intake.state.json` canonical states, events, transitions, guards, field policy and limits.
- `workflows/contract.fragment.json` generated full-contract block for the n8n workflow.
- `src/contract.ts` validator used by tests.
- `src/extract.ts` and `src/adapters/` rules/model extraction and classification, with the interface documented in `03_process/extract_classify.md`.
- Valid and invalid fixtures with real red/green transcripts in `docs/evidence/`.

## Check

Run `make verify` from the repository root. It is offline and requires Node 26 only.
