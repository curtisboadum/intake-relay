# Approving a draft

Read the saved draft before you decide. A human must approve any quote or cost request before delivery begins.

Approval queues one test delivery. Rejection queues none. An internal staff task already exists before approval.

The approval token is single-use and signed. It expires after seven days and binds strictly to the intake record. The database stores only the hashed token value. Never place the token in logs or URLs. Forged, expired, reused or wrong-intake tokens fail immediately.

```bash
node --test tests/approval.test.ts tests/pipeline.test.ts
```
