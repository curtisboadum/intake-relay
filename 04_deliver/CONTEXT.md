# 04_deliver

**Inputs:** approved replies and CRM-sync payloads.
**Process:** queue, attempt and track test-mode delivery, then sync to the local CRM. IR-01 defines delivery states and guards; runtime delivery arrives in IR-03/IR-04.
**Outputs:** outbox rows, delivery attempts and CRM-sync status.
**Check:** timeout becomes `DELIVERY_UNKNOWN`; retry only after confirmed reconciliation.
