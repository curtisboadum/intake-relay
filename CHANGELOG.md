# Changelog

## 2.0.2 · 22 December 2026

- Re-recorded the v2.0 walkthrough in the approved ElevenLabs `Curtis Clone` with the locked settings and one continuous generation request.
- Rebuilt the film using the Codex recording method: one continuous 1320x990 local take, evidence panels timed to the narration, and a fixed 440x990 caption rail with four words maximum per cue.
- Timed all 74 captions from ElevenLabs character alignment; 82.88 seconds at 25 fps, 1760x990. Updated README, Pages and QA records. No product behaviour changed.

## 2.0.1 · 22 December 2026

- Added the 79-second plain-English Intake Relay v2.0 walkthrough with fresh synthetic local captures, a neutral local narration and burned-in captions.
- Recorded replay/no-duplicate evidence in the captured run and labelled the separate online Gmail test, local capture and unverified live limits in the film and on the Pages landing page.
- Moved the earlier v1.1.0 film to `docs/v1.html` as clearly labelled history and replaced the Pages landing page with the v2 walkthrough.
- Added walkthrough capture, audio, caption, render and media-check scripts plus humanizer, independent review and QA evidence. No product behaviour changed.

## 2.0.0 · 22 December 2026

- Added the separate v2 Contact, Request, Job and Appointment service while preserving the v1 core and its 778 tests.
- Added a protected single-operator staff inbox with server-rendered HTML, vanilla JavaScript, scrypt auth, hashed sessions, CSRF checks, rate limits and an audit trail.
- Added a shared browser/server validation module, retry-safe request references, pinned Playwright and axe checks, and desktop/mobile CI.
- Added structured redacted request logs, persisted timing metrics, encrypted backup and restore, dry-run retention, a bounded load smoke and synthetic screenshots.
- Added an additive read-only migration for stored v1 intakes. It creates no delivery work and cannot recover requests v1 suppressed.
- Recorded Tier B staging as blocked on owner-supplied host, HTTPS, provider, mailbox and approval. No public deployment or real provider send is claimed.

## 1.1.0 · 22 December 2026

- Added a customer-only form and North Studio profile. Email delivery runs in a worker for the private server, so a slow mail handshake leaves it free to accept new enquiries.
- Separated staff access from the mail transport. A change in urgency now counts as a different request when the website sends a fresh ID.
- Added a workspace check, backup and restore. Capture and SMTP use separate workspaces.

- Added the office desk path. `make office-desk` starts a local n8n test workspace with an isolated .test SMTP receiver, captured email and a staff SQLite queue. It skips the legacy Wait and does not use a live CRM.
- Added `make office-serve`, a separate signed loopback server for a private website back end. It shares the business core, uses local SQLite and captures replies by default.
- Kept the real SMTP option disabled until an authorised deployment. No real mail provider has been tested.
- Recorded the office run in `EVIDENCE.md` and `docs/evidence/desk-run.json` with 3 form requests, 2 jobs, 1 duplicate submission, 1 SMTP acceptance, 1 local mail, 1 review pending, 0 approval decisions and 0 CRM changes. Receipt to draft took 3008 ms and receipt to test SMTP took 3232 ms.
- Added the customer form guide, screenshot and final candidate evidence for the 778-test verification and the studio and n8n repeat runs.
- Updated the walkthrough recording to 66.68 seconds and kept its links. Refreshed the README and operator runbook for the office path.
- Kept the v1.0.0 simulator as `make demo` with local Wait approvals, simulated delivery and a local CRM dry run.

## 1.0.0 · 22 December 2026

- Built the local intake pipeline with contract validation, consent checks, deduplication, rules extraction, optional local Qwen3 advisory classification, deterministic scoring and routing, persisted drafts and an approval gate.
- Implemented a transactional outbox with exclusive claims, crash recovery, reconciliation, retry backoff and dead letters.
- Connected simulated test delivery, local SQLite CRM sync in dry run and an optional signed loopback receiver.
- Generated the n8n intake and error workflows with parity checks against the canonical contract.
- Recorded a 67-second explanation of the quote workflow with a narrated screen capture, timed captions, a transcript and a separate eight-step replay.
- Added a workflow map built from n8n connections, a model comparison and a breakdown of the approval delay.
- Checked delivery against simulator receipts, separated the read key, shortened approval expiry and enforced the stored approval requirement.
- Added one bounded recovery attempt for a failed n8n resume. Local pricing questions now require review. A repeat request can skip the model when the intake already exists.
- Measured response times in two benchmark runs and displayed the results in a static timing dashboard.
- Defined the IR-01 contract layer, reusable validator, synthetic fixtures and adversarial contract tests.
- Documented the offline `make verify` acceptance script, operator runbook and security model.
