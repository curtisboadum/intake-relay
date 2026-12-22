# Changelog

## 1.0.0 · 22 December 2026

- Built the local intake pipeline with contract validation, consent checks, deduplication, rules extraction, optional local Qwen3 advisory classification, deterministic scoring and routing, persisted drafts and an approval gate.
- Implemented a transactional outbox with exclusive claims, crash recovery, reconciliation, retry backoff and dead letters.
- Connected simulated test delivery, local SQLite CRM sync in dry run and an optional signed loopback receiver.
- Generated the n8n intake and error workflows with parity checks against the canonical contract.
- Recorded a 67-second explanation of the quote workflow with a narrated screen capture, timed captions, a transcript and a separate eight-step replay.
- Added a workflow map built from n8n connections, a model comparison and a breakdown of the approval delay.
- Checked delivery against simulator receipts, separated the read key, shortened approval expiry and enforced the stored approval requirement.
- Added one bounded recovery attempt for a failed n8n resume. Local pricing questions now require review. A repeat request can skip the model when the intake already exists.
- Measured response times in two benchmark runs and displayed the results in a static timing dashboard.
- Defined the IR-01 contract layer, reusable validator, synthetic fixtures and adversarial contract tests.
- Documented the offline `make verify` acceptance script, operator runbook and security model.
