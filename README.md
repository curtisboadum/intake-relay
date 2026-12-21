# Intake Relay

Local-first enquiry intake for small service businesses. An enquiry should be validated, acknowledged quickly, deduplicated, qualified, routed and synced to a follow-up CRM without being missed or sent twice.

All examples are synthetic. Every service binds to loopback and runs in test mode.

## The 90-second path

0-76. Watch the [silent video](docs/media/demo.mp4), 76 seconds with no audio, or open the [interactive recorded replay](docs/index.html) locally. The replay is a recording of one walkthrough, not a live session.

76-90. Read the [benchmark record](docs/benchmark.json) and the [timing dashboard](docs/metrics.html), then the [capture log](docs/evidence/ir08-capture.txt) for duplicate and delivery evidence.

![Timing panel from the recorded walkthrough](docs/media/screenshots/06-timing.png)

The screenshot is a real capture from the 76-second run. It shows 1167 ms to draft, 22803 ms waiting for scripted approval and 23997 ms first response. These are one walkthrough, not benchmark percentiles.

## Problem and service owner

Service owner: the operator of a small service business, illustrated here by Alder & Pine Home Services, a fictional UK plumbing and heating company.

Problem: website, email and partner enquiries arrive through different channels. A lead can be missed, answered twice or filed in the wrong queue, and a quote reply needs a human decision before it leaves.

## Answer

The relay treats every enquiry as untrusted input. It validates the envelope and consent, normalises contacts, removes duplicates, extracts a service intent with deterministic rules, optionally asks a local model for an advisory label, scores and routes, persists a draft, waits for approval on quote replies, delivers once through a durable outbox and syncs the CRM in dry run.

The model never decides score, approval, routing or permissions.

## Proof map

| Claim | Proof command | Repository evidence |
| --- | --- | --- |
| Offline acceptance | `make verify` | [scripts/verify.sh](scripts/verify.sh), [IR-01 verify log](docs/evidence/IR-01-verify.log) |
| Contract and states | `make contract` | [01_contract/intake.state.json](01_contract/intake.state.json), [src/contract.ts](src/contract.ts) |
| Workflow fragment parity | `make workflow-check` | [workflows/contract.fragment.json](workflows/contract.fragment.json) |
| Delivery, uncertainty and recovery | `node --test tests/delivery.test.ts tests/delivery_recovery.test.ts` | [src/outbox.ts](src/outbox.ts), [delivery tests](tests/delivery.test.ts) |
| CRM dry run and signed receiver | `make smoke-follow-up-desk` | [src/adapters/crm_sync.ts](src/adapters/crm_sync.ts), [CRM tests](tests/crm-sync.test.ts) |
| Local demo form | `make demo` | [demo/form.html](demo/form.html), [src/gateway.ts](src/gateway.ts) |
| n8n smoke check | `make smoke-n8n` | [scripts/n8n_smoke.sh](scripts/n8n_smoke.sh), [smoke log](docs/evidence/ir05-smoke-n8n.txt) |
| Local model smoke check | `make smoke-ollama` | [scripts/smoke_ollama.ts](scripts/smoke_ollama.ts) |
| Measured timings | `make benchmark` or `make benchmark-ollama` | [docs/benchmark.json](docs/benchmark.json), [docs/metrics.html](docs/metrics.html) |

## Capability matrix

| Capability | Label | Basis |
| --- | --- | --- |
| Intake validation, consent, deduplication | Real local | Contract and pipeline tests, SQLite state |
| Rules extraction, scoring, routing, drafting | Real local | Deterministic extractor and six scoring factors |
| Local Qwen3 advisory classification | Real local, development fixtures only | 14/18 advisory agreement in each measured run, never authoritative |
| Human approval gate | Real local | Scripted operator decisions in tests and benchmark |
| Test delivery | Simulated | Local delivery simulator, no provider |
| CRM sync | Simulated or dry run | Local SQLite CRM, optional signed loopback receiver test |
| n8n intake and error workflows | Real local | Pinned n8n 2.50.17 smoke check on loopback |
| Replay of workflow dead letters | Real local test suite only | Not registered by the demo gateway |
| WhatsApp, GoHighLevel, Respond.io, vendor CRM, Azure, OpenAI cloud, Gmail/IMAP | Unverified, not implemented | No adapter exists |
| Production or hosted deployment | Unverified, not included | Single host, loopback only |
| Human usability, cold read, cross-language accuracy | Unverified, not measured | No study was run |

## Run

Requires Node 26 and Poppler `pdftotext` for PDF fixtures.

```bash
make verify
```

This is offline. It runs the test suites, workflow parity, mutation checks and the metrics page check.

The n8n package is pinned. Cache it once with network access.

```bash
npx --yes n8n@2.50.17 --version
```

Then run the local checks.

```bash
make smoke-n8n
make demo
```

Open `http://127.0.0.1:15860/` in one browser tab.

Optional local model checks need Ollama with `qwen3:4b`.

```bash
make smoke-ollama
```

The follow-up desk smoke uses a signed loopback receiver only. There is no deployed sheet.

```bash
make smoke-follow-up-desk
```

## Documentation

- [Architecture](docs/architecture.md)
- [Workflow](docs/workflow.md)
- [Case study](docs/case-study.md)
- [Operator runbook](docs/runbook.md)
- [Demo reproduction](docs/demo.md)
- [Security model](docs/security.md)
- [Evidence](EVIDENCE.md)
- [Benchmark](docs/benchmark.json) and [timing dashboard](docs/metrics.html)
- [Limits](docs/limits.md)
- [Licence](LICENSE)

## Data

The canonical example is Jordan Miles at Alder & Pine Home Services, a fictional UK plumbing and heating business, at `jordan.miles@example.test` and `+447700900101`. Use reserved test contacts only. There is no live domain or customer send path.

## Licence

MIT. See [LICENSE](LICENSE).
