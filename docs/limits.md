# Limits

These limits describe the repository as tested. There is no production deployment.

## Deployment

- One host only. Every listener binds to `127.0.0.1` and the design assumes a single machine.
- Test mode only. Delivery is the local simulator and CRM sync is a dry run against local SQLite.
- No real customer sends. No provider is contacted and no customer reply leaves the host.
- No production use. There is no hosted deployment, no monitoring service and no encryption at rest.
- Local n8n only, pinned to 2.50.17 for smoke checks. Its own security posture is outside this repository.

## Integrations

- No WhatsApp.
- No GoHighLevel.
- No Respond.io.
- No vendor CRM.
- No Azure.
- No OpenAI cloud model.
- No Gmail or IMAP connection.
- The follow-up desk is an optional signed loopback receiver test only. There is no deployed sheet.

## Data and measurement

- Synthetic development fixtures only. The 21-enquiry benchmark is not a held-out set.
- No measured cross-language accuracy.
- Approval wait is reported separately from pipeline time. It is not part of the draft clock.
- The recorded walkthrough used a scripted decision. Its 1167, 22803 and 23997 ms values are one run, not benchmark percentiles.
- No human usability study and no cold read took place.
- Benchmarks come from one machine, one Node version and one model digest. With 18 replies the nearest-rank p95 is the slowest observation.
- The local model is advisory. It does not decide score, approval, routing or permissions.

## Operator decisions

- Approval is a human gate in design but was scripted in the benchmark and the capture.
- Replay is available in the test suite but not in the demo gateway, which returns `REPLAY_UNAVAILABLE`.
- An uncertain delivery requires fresh reconciliation evidence. A timeout is not proof that nothing was sent.
