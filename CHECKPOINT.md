# Intake Relay v2.0 checkpoint

## Goal

A pilot-ready v2.0 for one synthetic business and one authenticated operator: public HTTPS enquiry intake, safe domain records, a protected staff inbox, evidence-based approval, one real provider email when Tier B access exists, delivery status, and a closed job with measured timings.

## Working boundary

- Worktree: `$HOME/Code/intake-relay-v2`
- Branch: `feat/intake-relay-v2`, based on `4309c2a64b44b5a8e958875658d4126e6825084b` (v1.1.0).
- `main`, published tags and releases are untouched.
- One project only. FD-02 and all other portfolio projects are deferred.
- Tier A requires no external access. Tier B deploy, real provider send and publication each wait for explicit owner approval and credentials supplied outside chat.

## Verified baseline

- `make verify` at `4309c2a`: 778 tests passed, contract and workflow parity passed, repository check passed, 4/4 mutants killed. Log: private scratch `intake-relay-v2-baseline.log`.

## Architecture decisions

1. Add a v2 pilot service and domain tables alongside the legacy core. The legacy 778-test path stays intact; public v2 routes and the v2 staff inbox use only the domain service.
2. `intake_events` remains the v1 technical ledger. v2 uses its own immutable request and delivery evidence so the old contact-wide suppression cannot leak into repeat business.
3. Contact matching uses normalized email and phone. Ambiguous keys that point to different contacts require operator resolution, never an automatic merge.
4. Request IDs and payload fingerprints are permanent. Semantic duplicate suppression uses a configurable window. After the window, the same contact may create a new job.
5. The v2 delivery queue is owned by the v2 service. Approval and enqueue happen in one transaction. Timeout becomes uncertain and is never auto-resent.
6. Staff UI is server-rendered HTML, CSS and vanilla JavaScript. Authentication is required in every mode, including local capture. Non-local mode fails startup without explicit auth configuration.
7. n8n remains a legacy demo and integration smoke path, not part of v2 production routing.

## Pending dependencies and owner gates

- Tier B host, HTTPS/domain, mail provider, verified sending domain, test mailbox, readback method and deploy approval: not supplied. Continue Tier A; record the exact blocker in IR-16 if still absent.
- Production publication/tag approval: not supplied. Stop at the verified candidate.
- Walkthrough voice permissions/credits and owner taste approval: not supplied. Do not block core delivery on voice; use a truthful silent/captioned run if unavailable.

## Progress

- [x] Baseline verified at 4309c2a.
- [x] Programme task queue updated with IR-11 through IR-17; FD-02 deferred.
- [x] IR-11 domain, invariants and migration: 9/9 tests green; additive v1 migration is read-only archive with no deliveries.
- [x] IR-12 local staff auth and inbox: scrypt verifier, hashed server sessions, CSRF, lockout; protected list/detail/actions; 4 auth + 5 HTTP tests green.
- [ ] IR-13 customer form, browser tests and accessibility: shared validation and 8/8 Playwright desktop/mobile + axe checks green; CI wiring and remaining negative tests pending.
- [ ] IR-14 frozen AI evaluation.
- [x] IR-15 operations and security: request-log redaction, metric timings, encrypted backup/restore, dry-run retention, 120-request load smoke and synthetic HTTP journey recorded. At-rest remains unverified without a host.
- [x] IR-16 Tier B status recorded as blocked: no host, HTTPS route, provider credentials, test mailbox or deploy/send approval supplied. No live step attempted.
- [ ] IR-17 front door, independent reviews and gate.

## Next action

Complete the frozen AI evaluation, commit the Tier A candidate, run independent code/security and QA/claims reviews, disposition findings, rerun clean-clone checks and update the programme gate.
