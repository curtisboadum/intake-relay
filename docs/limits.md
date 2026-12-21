# Limits

These limits describe the repository as tested. There is no live or production deployment.

## Deployment

- One host only. Every listener binds to `127.0.0.1` and the design assumes a single machine.
- Test mode only. Delivery is the local simulator and CRM sync is a dry run against local SQLite.
- No real customer sends. No provider is contacted and no customer reply leaves the host.
- No production use. There is no live deployment, no monitoring service and no encryption at rest.
- Local n8n only, pinned to 2.50.17 for smoke checks. Its own security posture is outside this repository.

## Integrations

- No WhatsApp, GoHighLevel, Respond.io, vendor CRM, Azure, OpenAI cloud model, Gmail or IMAP connection is used.
- The follow-up desk is an optional signed loopback receiver test only. There is no deployed sheet.

## Data and measurement

- Synthetic development fixtures only. The 21-enquiry benchmark is not a held-out set.
- No measured cross-language accuracy.
- Approval wait is reported separately from pipeline time. It is not part of the draft clock.
- The recorded walkthrough used a scripted decision. Its 1167, 22803 and 23997 ms values are one run, not benchmark percentiles.
- No human usability study and no human cold read took place. AI reviewers are separate and do not count as a human cold read.
- A gateway restart loses the n8n Wait path and other in-memory mappings. SQLite retains consumed nonces across restarts using the same file. `make demo` removes the temporary database on normal shutdown.
- Benchmarks come from one machine, one Node version and one model digest. With 18 replies the nearest-rank p95 is the slowest observation.
- The local model is advisory. It does not decide score, approval, routing or permissions.

## Operator decisions

- Approval is a human gate in design but was scripted in the benchmark and the capture.
- Replay is available in the test suite but not in the demo gateway, which returns `REPLAY_UNAVAILABLE`.
- An uncertain delivery requires fresh reconciliation evidence. A timeout is not proof that nothing was sent.
