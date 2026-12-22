# Operator runbook

This runbook covers the local test system only. Commands run from the repository root. All evidence is synthetic.

## Prerequisites

- Node 26, which provides native TypeScript execution and `node:sqlite`.
- Poppler `pdftotext` on `PATH` for PDF fixtures.
- An offline n8n cache for the demo and smoke checks. The pinned package is `n8n@2.50.17`.

Check the tools.

```bash
node --version
pdftotext -v
```

## Verify the repository

```bash
make verify
```

`scripts/verify.sh` runs every test file, the workflow contract parity check, the n8n workflow parity check, the mutation checker and the metrics page check. The repository check also scans tracked files for broken local links and potential secrets. It is offline and needs no n8n cache.

Targeted checks.

```bash
make contract
make workflow-check
node --test tests/server.test.ts
node --test tests/delivery_recovery.test.ts
```

Read the first failing test, then compare with the matching red and green transcript in `docs/evidence/`. Do not weaken a test to get green.

## Local demo

```bash
make demo
```

Open `http://127.0.0.1:15860/`. The demo uses a fresh temporary directory and a generated bridge credential. It binds only to loopback.

Ports are 15860 for the app, 15861 for the relay core, 15862 for n8n and 15863 for the n8n runners broker. All four must be free.

Press `Ctrl+C` in the demo terminal to stop it. The temporary database is deleted on exit. Never expose the demo beyond loopback.

### Demo with the local model

```bash
make demo ALLOW_REAL_MODEL=1
```

This uses the fixed loopback Ollama endpoint at `127.0.0.1:11434` with `qwen3:4b`. Ollama must already be running with that model. The real-model path was independently verified with the local model. Under CI the rules extractor is always used regardless of this flag.

## n8n smoke check

Cache `n8n@2.50.17` first, then run the smoke check offline.

```bash
make smoke-n8n
```

The smoke check starts a fresh n8n instance in a temporary directory with the same port layout as the demo. It imports the generated bridge credential, imports and publishes both workflows, then runs the synthetic pipeline checks. A busy port fails closed with a clear message.

## Recovery of an uncertain delivery

An uncertain delivery is an intake in `DELIVERY_UNKNOWN` after a timeout, a crash or an interrupted claim. Reconcile the attempt before considering another send.

There is no operator CLI for reconciliation. The recovery entry point is `relay.reconcile(id, evidence)` on the `Relay` object in `src/state.ts`. A small local Node process can open the same database with `createRelay` and call it. The evidence object must have exactly three fields.

```json
{ "attempt": 1, "outcome": "delivered", "observed_at": 1766300000000 }
```

Use the latest `delivery_attempts.attempt_number` for `attempt`. Use the current time in milliseconds for `observed_at`, no earlier than the attempt creation time. `outcome` is `delivered` or `not_delivered`.

The result is one of these.

- `delivered` moves the intake to `DELIVERED_TEST` without a second transport call.
- `not_delivered` moves it to `RETRY_WAIT` for a later attempt, or to `DEAD_LETTER` when the attempt cap is reached.
- Malformed, stale or mismatched evidence changes nothing and returns a `reason_code`.

Check which transport handled the attempt. For a simulator delivery, the local inbox receipt must match the outbox ID, intake ID and exact reply. A `delivered` claim needs that receipt. If the simulator inbox is intact and has no matching row, the operator can submit `not_delivered`.

An injected test transport relies on the operator's statement. It has no local inbox or external provider. If the simulator inbox table is missing, reconciliation returns `DESTINATION_INBOX_UNAVAILABLE`. An attempt with no recorded transport returns `DESTINATION_PROVENANCE_UNKNOWN`.

Verify the behaviour with the synthetic tests.

```bash
node --test --test-name-pattern='a crashed worker is recovered' tests/delivery_recovery.test.ts
node --test --test-name-pattern='fresh confirmed delivery reconciles' tests/delivery.test.ts
node --test --test-name-pattern='fresh not_delivered retries' tests/delivery.test.ts
```

Never retry an uncertain delivery from the provider side without evidence. A timeout is not proof that nothing was sent.

## Recovery of a workflow dead letter

A workflow dead letter is a failed n8n execution for an intake that still has a pending approval and a saved draft. Replay creates a new pending approval. It does not deliver anything and it does not touch an uncertain delivery.

The exact signed command is documented in `05_exceptions/dead_letter.md`.

```json
{ "kind": "replay", "intake_id": "int_...", "dead_letter_id": 1, "decision": "approved" }
```

The wrapper is the same HMAC format used by every command POST. The command is accepted only when the dead letter is an unresolved workflow error, the intake is `AWAITING_APPROVAL` with a pending approval and draft, no outbox row exists, and the server has the private `onReplayApproval` callback.

The local demo gateway does not register that callback, so replay returns `REPLAY_UNAVAILABLE` there. Use the test suite as the executable reference.

```bash
node --test --test-name-pattern='replay recovery' tests/server.test.ts
```

Replay rotates the approval token. The old token becomes invalid and the new token goes only to the private callback. The rotated token gets a fresh one-hour expiry. The operator must then approve through the ordinary approval path.

Replay applies only to a workflow dead letter. A delivery dead letter is refused with `WRONG_STAGE`, even when its reason code is `WORKFLOW_ERROR`.

## Recovery of a failed Wait resume

The core queues delivery when an approval succeeds, then the gateway resumes the n8n Wait. If that resume fails, the gateway keeps one pending Wait entry for the approved intake. The entry holds the identical signed payload, so a retry does not create a second delivery attempt.

`gateway.retryWaiting(intakeId)` is the only recovery action. It is an in-process method on the Gateway object. There is no HTTP retry route and no operator CLI.

It returns `true` only when the entry exists, is at most 120 seconds old, still matches the execution and stored Wait path mappings, the core reports `DELIVERY_QUEUED` and the resume succeeds. The call claims the entry before its first await, so at most one concurrent caller can attempt it. The entry is discarded after one attempt, whether it succeeds or fails. A rejected decision is not retained, and a gateway restart loses the entry.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `make verify` fails on workflow parity | A contract or generator change was not regenerated | Run `node scripts/generate_workflow_contract.mjs` and `node scripts/generate_n8n_workflows.mjs`, then rerun `make verify` |
| `loopback port ... is already in use` | An earlier demo or smoke instance is running | Stop the earlier process and confirm ports 15860 to 15863 are free |
| n8n smoke cannot find the package offline | The pinned package is not cached | Cache `n8n@2.50.17` once with network access, then rerun offline |
| PDF tests fail | Poppler is missing | Install Poppler and confirm `pdftotext -v` works |
| Signed command returns 401 | Wrong secret, clock skew beyond five minutes, or a reused nonce | Check the clock and use a fresh wrapper |
| `IN_FLIGHT` keeps returning | The owning worker is alive | Wait for the owner. Never kill an unrelated process |
| Delivery stays `DELIVERY_UNKNOWN` | No fresh evidence yet | Confirm the outcome, then reconcile as above |
| CRM sync returns `CONFLICT` | Email or phone matches another contact with a different identity tuple | Investigate the contact. Do not overwrite it |
| Demo shows identity conflict 409 | The submitted contact duplicates an existing demo contact with different details | Restart the demo with `Ctrl+C` for a clean database |
| Model mode stays rules | `ALLOW_REAL_MODEL` is unset, `CI` is set, or Ollama is unavailable | Check the flag, the environment and the local model |
| `/replay` returns `REPLAY_UNAVAILABLE` | The server was started without the private replay callback | Use a process that registers `onReplayApproval` |
| Approval returns `TOKEN_EXPIRED` | The one-hour approval window has passed | There is no reissue route. Replay applies only to a workflow dead letter with a pending approval |
| `retryWaiting` returns `false` | No pending entry, it is older than 120 seconds, the mappings changed, the intake is not `DELIVERY_QUEUED`, or the resume failed | Check the core state. The entry allows one attempt and is lost on restart |
| Reconciliation returns `DESTINATION_INBOX_UNAVAILABLE` | The simulator inbox table is missing | Treat it as store loss. Do not recreate an empty inbox |
| A repeat enquiry returns as a duplicate after a rejection | Email or phone already belongs to the original intake | There is no reopen or merge action. Investigate the original intake |

## Evidence and source links

- Contract and validator, `01_contract/intake.state.json` and `src/contract.ts`.
- HTTP surface, `02_ingest/validation.md` and `src/server.ts`.
- Delivery and recovery, `05_exceptions/retry_policy.md` and `src/outbox.ts`.
- Dead letters and replay, `05_exceptions/dead_letter.md`.
- CRM sync, `04_deliver/crm_sync.md` and `src/adapters/crm_sync.ts`.
- Security model, `docs/security.md`.
- Test transcripts, `docs/evidence/`.
