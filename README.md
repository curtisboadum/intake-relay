# Intake Relay

Local-first enquiry intake for small service businesses. Every enquiry should be validated, acknowledged quickly, deduplicated, qualified, routed and synced to a follow-up CRM without missing or duplicating a lead.

**Status: IR-01.** This repository currently contains the canonical state contract, a reusable contract validator, valid and invalid fixtures, a generated n8n contract fragment, ICM stage contexts, CI skeleton and offline verification. Runtime intake, extraction, approval, delivery and metrics services are not implemented yet.

## Verify

Requires Node 26. No packages are installed.

```bash
make verify
```

This runs the contract test suites and checks that `workflows/contract.fragment.json` matches the full canonical contract.

## Layout

- `01_contract/` canonical state machine and payload policy.
- `02_ingest/` `03_process/` `04_deliver/` `05_exceptions/` ICM stage contracts.
- `src/contract.ts` validator shared by tests.
- `fixtures/valid/` accepted synthetic enquiries.
- `fixtures/invalid/` adversarial contract cases.
- `tests/` contract and negative contract tests.
- `docs/evidence/` real red/green transcripts.

## Data

All examples are synthetic. The canonical example is Jordan Miles at Alder & Pine Home Services, a fictional UK plumbing/heating business. Use reserved test contacts only (`example.test`, `+447700900101`). There is no live domain or customer send path.

## Licence

MIT. See `LICENSE`.
