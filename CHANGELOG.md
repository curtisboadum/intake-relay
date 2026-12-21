# Changelog

## Unreleased

- Built the local intake pipeline with contract validation, consent checks, deduplication, rules extraction, optional local Qwen3 advisory classification, deterministic scoring and routing, persisted drafts and an approval gate.
- Implemented a transactional outbox with exclusive claims, crash recovery, reconciliation, retry backoff and dead letters.
- Connected simulated test delivery, local SQLite CRM sync in dry run and an optional signed loopback receiver.
- Generated the n8n intake and error workflows with parity checks against the canonical contract.
- Recorded a 76-second walkthrough of the local operator form and built an offline replay.
- Measured response times in two benchmark runs and displayed the results in a static timing dashboard.
- Defined the IR-01 contract layer, reusable validator, synthetic fixtures and adversarial contract tests.
- Documented the offline `make verify` acceptance script, operator runbook and security model.
