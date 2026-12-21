# 04_deliver

**Inputs:** approved replies and CRM-sync payloads.
**Process:** queue, attempt and track test-mode delivery, then sync to the local CRM. IR-01 defines delivery states and guards. IR-04 delivers the persisted deterministic draft as the outbox reply, defaults to the durable delivery simulator instead of a fake success, keeps quote/estimate/draft/cost/pricing behind approval, and never queues spam.
**Outputs:** outbox rows, delivery attempts, simulator inbox entries and CRM-sync status.
**Check:** timeout becomes `DELIVERY_UNKNOWN`; retry only after confirmed reconciliation; the delivered reply is exactly the persisted draft.
