# Intake Relay

A customer reports a leak, hears nothing back and sends the form again. Now two people could pick up the same job. I built Intake Relay to give the customer a confirmation and the team one record to work from.

[Watch the 67-second walkthrough](https://curtisboadum.github.io/intake-relay/) · [Trace the workflow](https://curtisboadum.github.io/intake-relay/engineering.html) · [Adapt it to your business](docs/business.md)

## One leak, three submissions

I used a fictional customer and a local mail server. Each submission went through the imported n8n workflow and the TypeScript service.

| What Jordan sent | What the team saw |
| --- | --- |
| A request for a plumber to check the leak under his kitchen sink | One job in plumbing. The test inbox received the confirmation |
| Exactly the same details again | One blocked repeat. Still one job and one email |
| A question about the cost of the repair | A second job held for staff review. No price or second email went out |

![Jordan’s plumbing job, the rules decision and the suggestion from Qwen3 4B](docs/media/screenshots/04-plumbing.png)

The service Jordan selected put his job in plumbing. The rules classified it as `SUPPORT`. Qwen3 4B running locally through Ollama suggested `NEW_ENQUIRY`. It also missed four of 18 known examples in an [earlier check](docs/benchmark.json). That’s why I kept the routing and approval decisions in code. You can run the whole desk with Ollama switched off.

In [this one run](docs/evidence/desk-run.json), the service saved the draft in **3.008 seconds**. The test server accepted it at **3.232 seconds**. Both clocks start when the service receives the request. Neither measures a customer reading an email.

## Run the office desk

You need Node 26, Python 3.9 or later and Poppler `pdftotext` on `PATH`.

Cache the pinned n8n package once with network access.

```bash
npx --yes n8n@2.50.17 --version
```

Then start the desk with a temporary data directory.

```bash
export DATA_DIR="$(mktemp -d)/office"
make office-init
make office-desk
```

Open the gateway URL printed in the terminal. Use [Jordan’s sample details](docs/demo.md) to see the jobs, draft and captured email. Stop the desk with Ctrl+C. To include the local model, start Ollama with `qwen3:4b` installed and run `ALLOW_REAL_MODEL=1 make office-desk` in the same shell.

## Use another business

[Try the customer form with North Studio](docs/customer-form.md). This runs locally with Node 26, Python 3.9 or later and Make. You can send a portrait enquiry, repeat it and ask for the cost of prints. Check the private queue afterwards.

Copy [the profile](config/alder-pine.json), change the sender, services, queues and review flags, then initialise an empty private directory with that profile. [North Studio](config/north-studio.json) shows how the same code handles portrait bookings and print quotes. The [website check](scripts/check_customer_site.test.ts) follows the form into the real database and capture inbox. The [restart check](tests/business-deployment.test.ts) verifies what survives when the server restarts.

The local desk uses n8n. For an existing website, stop the desk and run `make office-serve`. Connect the private website back end through the [signed adapter](docs/business.md#signed-serve-mode). This path goes directly to the same TypeScript service. Staff can [review and close jobs](docs/operations-business.md) separately from email delivery.

Both paths start in capture mode. Before going live you’ll need an authenticated website back end, a separate private workspace, a real sender and an authorised provider test. Review [data handling and access](docs/security.md) first. I haven’t tested a real mail provider, a live CRM or a staff response time.

## Previous simulator (v1.0.0)

Version 1.0.0 is the earlier simulator. `make demo` opens it with local Wait approvals, simulated delivery and a local CRM dry run. It is kept for reference and is not the current office path. The [v1.0.0 media](https://github.com/curtisboadum/intake-relay/tree/v1.0.0/docs/media) shows that release.

## Checks

In a Git checkout, `make verify` runs the offline acceptance checks. It runs the tests, compares the workflow exports and generated pages with their sources, exercises four code mutations and looks for broken local links and exposed credentials.

```bash
make verify
```

See [evidence by release](EVIDENCE.md) for the recorded run and earlier checks.

Run the integration checks individually as needed.

```bash
make contract
make workflow-check
make smoke-n8n
make smoke-ollama
make smoke-follow-up-desk
```

| Command | What it checks | Evidence |
| --- | --- | --- |
| `make verify` | Offline acceptance | [scripts/verify.sh](scripts/verify.sh) |
| `make contract` | Contract and states | [01_contract/intake.state.json](01_contract/intake.state.json) |
| `make workflow-check` | Workflow fragment parity | [workflows/contract.fragment.json](workflows/contract.fragment.json) |
| `make smoke-n8n` | Local n8n import and error path | [scripts/n8n_smoke.sh](scripts/n8n_smoke.sh) |
| `make smoke-ollama` | Local model check | [scripts/smoke_ollama.ts](scripts/smoke_ollama.ts) |
| `make smoke-follow-up-desk` | Signed loopback CRM receiver | [src/adapters/crm_sync.ts](src/adapters/crm_sync.ts) |

## Documentation

- [Business setup](docs/business.md)
- [Business operations](docs/operations-business.md)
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

Use fictional contacts such as `jordan.miles@example.test` and `+447700900101`. The local database stores the submitted text and contact fields. Keep real customer data out of it.

## Licence

The [MIT licence](LICENSE) covers the original code and workflow JSON. The recording includes an AI version of my voice. The code licence excludes the narration. The n8n runtime and fonts have separate terms. See the [third-party notices](docs/security.md).
