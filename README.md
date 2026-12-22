# Intake Relay

## The 90-second path

I built Intake Relay to get an enquiry in front of the right person with a reply ready to check. In this example, Jordan needs a quote for a leaking water heater. He submits the same form twice.

**First 67 seconds**  [Watch the workflow](https://curtisboadum.github.io/intake-relay/media/demo.mp4) or [step through the enquiry](https://curtisboadum.github.io/intake-relay/). The recording uses synthetic data, a scripted approval and a local test inbox. A separate SQLite check shows one reply after two submissions.

**Next 23 seconds**  [Trace the n8n handoff](https://curtisboadum.github.io/intake-relay/engineering.html#flow), [check the model's suggestions](https://curtisboadum.github.io/intake-relay/engineering.html#model) or [see where the time went](https://curtisboadum.github.io/intake-relay/engineering.html#timing).

The [video](docs/media/demo.mp4), [transcript](docs/media/transcript.txt), [captions](docs/media/captions.vtt), [replay](docs/index.html) and [workflow map](docs/engineering.html) are also in this repository.

![Timing panel from the recorded walkthrough](docs/media/screenshots/06-timing.png)

In this run, the relay took 1,167 ms to draft the reply. Scripted approval took 22,803 ms. The first response took 23,997 ms including simulated delivery.

## At the service desk

Alder & Pine is a fictional UK plumbing and heating company. The operator checks requests from the website, email and partner forms. A missed enquiry can sit unanswered. A second submission can prompt two replies.

Intake Relay checks consent and contact details before it creates a task. Local rules classify, score and route the request. An optional Qwen3 model suggests a category. The rules determine what the operator must approve.

For a quote request the operator reviews an acknowledgement with no price in it. After approval the relay records a test reply and simulates the CRM update in SQLite. An uncertain result stops further sends until the operator checks the evidence.

This demo treats a matching email or phone as one lead. A returning customer with a different job could be counted as a duplicate. See [identity and recovery limits](docs/limits.md).

## Proof map

| Claim | Proof command | Repository evidence |
| --- | --- | --- |
| Offline acceptance | `make verify` | [scripts/verify.sh](scripts/verify.sh), [release checks](docs/evidence/ir10-verify.txt) |
| Contract and states | `make contract` | [01_contract/intake.state.json](01_contract/intake.state.json), [src/contract.ts](src/contract.ts) |
| Workflow fragment parity | `make workflow-check` | [workflows/contract.fragment.json](workflows/contract.fragment.json) |
| Delivery, uncertainty and recovery | `node --test tests/delivery.test.ts tests/delivery_recovery.test.ts` | [src/outbox.ts](src/outbox.ts), [delivery tests](tests/delivery.test.ts) |
| CRM dry run and signed receiver | `make smoke-follow-up-desk` | [src/adapters/crm_sync.ts](src/adapters/crm_sync.ts), [CRM tests](tests/crm-sync.test.ts) |
| Local demo form | `make demo` | [demo/form.html](demo/form.html), [src/gateway.ts](src/gateway.ts) |
| n8n smoke check | `make smoke-n8n` | [scripts/n8n_smoke.sh](scripts/n8n_smoke.sh), [smoke log](docs/evidence/ir10-smoke.txt) |
| Local model smoke check | `make smoke-ollama` | [scripts/smoke_ollama.ts](scripts/smoke_ollama.ts) |
| Measured timings | `make benchmark` or `make benchmark-ollama` | [docs/benchmark.json](docs/benchmark.json), [docs/metrics.html](docs/metrics.html) |

## Capability matrix

| Capability | Label | Basis |
| --- | --- | --- |
| Intake validation, consent, deduplication | Real local | Contract and pipeline tests, SQLite state |
| Synthetic email and text PDF intake | Real local parsing, simulated mailbox | [Mail adapter](02_ingest/email.md), [PDF tests](tests/pdf.test.ts) |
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

## Run from a clean clone

Requires Node 26 and Poppler `pdftotext` for PDF fixtures.

```bash
make verify
```

The offline checks run the tests, compare the workflow exports and generated pages with their sources, exercise four code mutations and look for broken local links and exposed credentials.

The n8n package is pinned. Cache it once with network access.

```bash
npx --yes n8n@2.50.17 --version
```

Then run the local checks.

```bash
make smoke-n8n
make demo
```

Open `http://127.0.0.1:15860/` in one browser tab. Follow the [eight steps](docs/demo.md). Stop the demo with `Ctrl+C` before running another instance.

Optional local model checks need Ollama with `qwen3:4b`.

```bash
make smoke-ollama
```

The Follow-up Desk check sends signed synthetic events to a loopback test receiver. It runs without Google Sheets.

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
- [Evidence and acceptance checks](EVIDENCE.md)
- [Independent review decisions](docs/reviews/dispositions.md)
- [Benchmark](docs/benchmark.json) and [timing dashboard](docs/metrics.html)
- [Limits](docs/limits.md)
- [Licence](LICENSE)

## Data

Use synthetic contacts such as `jordan.miles@example.test` and `+447700900101`. The local database stores the submitted text and contact fields. Keep real customer data out of it.

## Licence

The [MIT licence](LICENSE) covers the original code and workflow JSON. The recording includes an AI version of my voice. The code licence excludes the narration. The n8n runtime and fonts have separate terms. See the [third-party notices](docs/security.md).
