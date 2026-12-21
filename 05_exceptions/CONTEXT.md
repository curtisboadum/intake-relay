# 05_exceptions

## Inputs

Failed validation, extraction, delivery or CRM-sync records.

## Process

Bounded retries, durable dead-letter storage, approved workflow replay and evidence-based reconciliation. Delivery claims record an owning process id, so a crashed worker is recovered to `DELIVERY_UNKNOWN` without a second send. Reconciliation applies only to the latest attempt with fresh evidence.

`POST /replay` rotates a lost approval for an unresolved workflow dead letter. It does not deliver, queue or resume an uncertain delivery. The caller must still approve the rotated token through the ordinary path. There is no automatic replay.

## Outputs

`dead_letters` rows with a `reason_code`, redacted audit entries, replay decisions and reconciled delivery states.

## Check

Dead-letter replay is approved, audited and resolved once. An unknown delivery is never retried without evidence.

```bash
node --test --test-name-pattern='replay recovery' tests/server.test.ts
node --test tests/delivery_recovery.test.ts
```

Detail is in `dead_letter.md`, `retry_policy.md` and `../docs/runbook.md`.
