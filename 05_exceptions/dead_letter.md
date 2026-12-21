# Dead letters and approved replay

A dead letter is a durable `dead_letters` row for a terminal workflow or delivery
failure. It is not a delivery queue and it never resumes work by itself.

## Manual replay boundary

`POST /replay` is an internal signed command, using the same HMAC wrapper, nonce
and timestamp window as `/errors`. The exact command is:

```json
{ "kind": "replay", "intake_id": "int_...", "dead_letter_id": 1, "decision": "approved" }
```

It is accepted only when all of these hold:

- the command is signed, unexpired and its nonce is unused;
- the dead letter is an unresolved `workflow` / `WORKFLOW_ERROR` row for the
  same intake;
- the intake is still `AWAITING_APPROVAL` with a pending approval and a saved
  draft;
- no outbox row exists for the intake;
- the server has a private synchronous `onReplayApproval` callback.

Replay rotates the lost approval token with a new random hash and expiry, so the
previous token is invalid. It resolves the dead letter once and appends an
`operator:replay` / `workflow.replayed` audit entry without tokens or customer
data. The new token goes only to the private callback, never to HTTP.

Replay does not approve the quote, queue or deliver anything, and does not
resume a terminal or uncertain delivery state. The operator must still approve
the rotated token through the ordinary approval path. There is no automatic
replay, and a missing callback fails closed.

## Check

```bash
node --test --test-name-pattern='replay recovery' tests/server.test.ts
```
