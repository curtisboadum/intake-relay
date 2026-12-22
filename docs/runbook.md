# Operator runbook

This runbook covers the local test system only. Commands run from the repository root. All evidence is synthetic.

## Customer-only form

Use [the studio exercise](customer-form.md) to try a public-facing form privately. Run `make office-serve` on 127.0.0.1 port 15861 and `make office-form` on port 15864 in separate terminals with the same capture directory. The staff desk uses a different entry point. Stop both website processes before starting it or running integration checks.

## Office desk

`make office-desk` is the default demo in version 1.1.0. It starts an actual local n8n test workspace with an isolated .test SMTP receiver, captured email and a staff SQLite queue. It skips the legacy Wait and does not use a live CRM.

See [setup](business.md), [operations](operations-business.md) and the [new run](evidence/desk-run.json).

## Prerequisites

- Node 26, which provides native TypeScript execution and `node:sqlite`.
- Python 3.9.
- Poppler `pdftotext` on `PATH` for PDF fixtures.
- An offline n8n cache for the office desk and smoke checks. The pinned package is `n8n@2.50.17`.

Check the tools.

```bash
node --version
python3 --version
pdftotext -v
```

## First office run

Cache the n8n package once with network access.

```bash
npx --yes n8n@2.50.17 --version
```

Use a temporary data directory and initialise it.

```bash
export DATA_DIR="$(mktemp -d)/office"
make office-init
make office-desk
```

The desk keeps captured mail and the staff queue under `DATA_DIR`. Keep that directory if you want to inspect the SQLite queue after the run.

To use the local model, pass the flag.

```bash
make office-desk ALLOW_REAL_MODEL=1
```

Ollama must be running with `qwen3:4b`. The recorded run shows the rules result and the model suggestion side by side. The model is advisory.

## Website back end

```bash
make office-serve
```

This is a separate signed loopback server for a private website back end. It uses the same business core with local SQLite and captures replies by default. It is not the office desk demo.

## Real SMTP

The real SMTP option is disabled until an authorised deployment enables it. This repository has never been tested with a real mail provider. The office desk uses an isolated .test receiver, so no real message leaves the machine.

## Verify the repository

```bash
make verify
```

`scripts/verify.sh` runs the test files under `tests/*.test.ts`, the workflow contract parity check, the n8n workflow parity check, the repository check, the mutation checker, the metrics page check and the engineering page check. It is offline and needs no n8n cache. The [customer-site test](../scripts/check_customer_site.test.ts) starts local loopback services and runs separately in CI with `node --test scripts/check_customer_site.test.ts`.

Targeted checks.

```bash
make contract
make workflow-check
node --test tests/server.test.ts
node --test tests/delivery_recovery.test.ts
```

Read the first failing test, then compare with the matching red and green transcript in `docs/evidence/`. Do not weaken a test to get green.

## Recovery of an uncertain delivery

An uncertain delivery is an intake in `DELIVERY_UNKNOWN` after a timeout, a crash or an interrupted claim. Reconcile the attempt before considering another send.

For the private business service, use `node scripts/business.ts resolve` as described in [business operations](operations-business.md). For the core simulator, the recovery entry point is `relay.reconcile(id, evidence)` on the `Relay` object in `src/state.ts`. A small local Node process can open the same database with `createRelay` and call it. The evidence object must have exactly three fields.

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

## Previous simulator (v1.0.0)

```bash
make demo
```

This opens the earlier local simulator with local Wait approvals, simulated delivery and a local CRM dry run. It is kept for reference and is not the current office path. The [v1.0.0 media](https://github.com/curtisboadum/intake-relay/tree/v1.0.0/docs/media) shows that release.

Open `http://127.0.0.1:15860/`. Ports are 15860 for the app, 15861 for the relay core, 15862 for n8n and 15863 for the n8n runners broker. All four must be free. Stop it with `Ctrl+C`.

### Legacy Wait recovery

The core queues delivery when an approval succeeds, then the gateway resumes the n8n Wait. If that resume fails, the gateway keeps one pending Wait entry for the approved intake. The entry holds the identical signed payload, so a retry does not create a second delivery attempt.

`gateway.retryWaiting(intakeId)` is the only recovery action. It is an in-process method on the Gateway object. There is no HTTP retry route and no operator CLI.

It returns `true` only when the entry exists, is at most 120 seconds old, still matches the execution and stored Wait path mappings, the core reports `DELIVERY_QUEUED` and the resume succeeds. The call claims the entry before its first await, so at most one concurrent caller can attempt it. The entry is discarded after one attempt, whether it succeeds or fails. A rejected decision is not retained, and a gateway restart loses the entry.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `make verify` fails on workflow parity | A contract or generator change was not regenerated | Run `node scripts/generate_workflow_contract.mjs` and `node scripts/generate_n8n_workflows.mjs`, then rerun `make verify` |
| `loopback port ... is already in use` | An earlier demo, office or form process is running | Stop the process using the port named in the error. The demo uses 15860 to 15863; the signed form path uses 15861 and 15864. See [business](business.md) and [customer form](customer-form.md) |
| n8n cannot find the package offline | The pinned package is not cached | Cache `n8n@2.50.17` once with network access, then rerun offline |
| PDF tests fail | Poppler is missing | Install Poppler and confirm `pdftotext -v` works |
| Signed command returns 401 | Wrong secret, clock skew beyond five minutes, or a reused nonce | Check the clock and use a fresh wrapper |
| `IN_FLIGHT` keeps returning | The owning worker is alive | Wait for the owner. Never kill an unrelated process |
| Delivery stays `DELIVERY_UNKNOWN` | No fresh evidence yet | Confirm the outcome, then reconcile as above |
| CRM sync returns `CONFLICT` | Email or phone matches another contact with a different identity tuple | Investigate the contact. Do not overwrite it |
| Demo shows identity conflict 409 | The submitted contact duplicates an existing demo contact with different details | Restart the demo with `Ctrl+C` for a clean database |
| Model mode stays rules | `ALLOW_REAL_MODEL` is unset, `CI` is set, or Ollama is unavailable | Check the flag, the environment and the local model |
| `/replay` returns `REPLAY_UNAVAILABLE` | The server was started without the private replay callback | Use a process that registers `onReplayApproval` |
| Approval returns `TOKEN_EXPIRED` | The one-hour approval window has passed | There is no reissue route. Replay applies only to a workflow dead letter with a pending approval |
| `retryWaiting` returns `false` in the previous simulator | No pending entry, it is older than 120 seconds, the mappings changed, the intake is not `DELIVERY_QUEUED`, or the resume failed | Check the core state. The entry allows one attempt and is lost on restart |
| Reconciliation returns `DESTINATION_INBOX_UNAVAILABLE` | The simulator inbox table is missing | Treat it as store loss. Do not recreate an empty inbox |
| A repeat enquiry returns as a duplicate after a rejection | Email or phone already belongs to the original intake | There is no reopen or merge action. Investigate the original intake |

## Evidence and source links

- Business setup, `business.md`.
- Business operations, `operations-business.md`.
- Office run record, `evidence/desk-run.json`.
- Contract and validator, `01_contract/intake.state.json` and `src/contract.ts`.
- HTTP surface, `02_ingest/validation.md` and `src/server.ts`.
- Delivery and recovery, `05_exceptions/retry_policy.md` and `src/outbox.ts`.
- Dead letters and replay, `05_exceptions/dead_letter.md`.
- CRM sync, `04_deliver/crm_sync.md` and `src/adapters/crm_sync.ts`.
- Security model, `docs/security.md`.
- Test transcripts, `docs/evidence/`.
