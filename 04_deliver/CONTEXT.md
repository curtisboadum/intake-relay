# 04_deliver

## Inputs

Approved drafts and CRM-sync payloads.

## Process

Queue, attempt and track test-mode delivery, then sync to the local CRM. Delivery uses the durable outbox in `src/outbox.ts` with exclusive claims, bounded retries and explicit reconciliation. The default transport is the local simulator. Quote, estimate, draft, cost and pricing stay behind approval, and spam is never queued.

CRM sync in `src/adapters/crm_sync.ts` is a deterministic dry run against local SQLite by default. `crm_sync.md` covers the events, identity conflicts, the 409 acknowledgement and the explicitly opted-in signed localhost connector. No external vendor is called.

## Outputs

Outbox rows, delivery attempts, simulator inbox entries, CRM contacts, durable CRM events and CRM-sync status.

## Check

A timeout becomes `DELIVERY_UNKNOWN` and is never retried without fresh evidence. The delivered reply is exactly the persisted draft. CRM sync is `DRY_RUN`, `SYNCED`, `CONFLICT`, `BLOCKED` or `UNKNOWN`, and an unconfirmed claim is never resent.

```bash
node --test tests/delivery.test.ts tests/delivery_recovery.test.ts tests/delivery-sim.test.ts tests/crm-sync.test.ts tests/crm_conflict.test.ts
```

Recovery policy is in `../05_exceptions/retry_policy.md` and `../docs/runbook.md`.
