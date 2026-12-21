# Changelog

## Unreleased

- Added the local intake pipeline with contract validation, consent checks, deduplication, rules extraction, optional local Qwen3 advisory classification, deterministic scoring and routing, persisted drafts and an approval gate.
- Added a transactional delivery outbox with exclusive claims, crash recovery, reconciliation, retry backoff and dead letters.
- Added simulated test delivery, local SQLite CRM sync in dry run and an optional signed loopback receiver.
- Added the n8n intake and error workflows with parity checks against the canonical contract.
- Added the loopback gateway and operator form, the 76-second recorded walkthrough and the offline replay.
- Added operator metrics, measured benchmark runs and the static timing dashboard.
- Added the IR-01 contract layer, reusable validator, synthetic fixtures and adversarial contract tests.
- Added the offline `make verify` acceptance script, operator runbook and security model.
