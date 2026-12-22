# Intake Relay v2.0 checkpoint

## v2.0.2 walkthrough replacement (published, 22 December 2026)

- Branch: `feat/v2-codex-method-elevenlabs` from `main` at `be55363`; tags `v2.0.0` and `v2.0.1` remain untouched.
- Trigger: v2.0.1 broke the established rules (neutral voice, paragraph captions in a composed slideshow). This version uses the approved ElevenLabs `Curtis Clone` and the Codex recording method.
- Voice: Curtis Clone `3BmJa2CD7Ot7CF2vo1Zy`, `eleven_multilingual_v2`, locked settings, one request, 1,183 characters, 82.059 s, character-cost header 521, 145,763 credits remaining before generation, overage disabled.
- Script: 215 words, 74 cues of four words maximum, independent read PASS, humanizer pass recorded; first-person builder voice.
- Take: one continuous 1320x990 Playwright recording, 52.72 s; actions scheduled against voice timeline, 0-4 ms lateness; source marker cut at frame 7.
- Run: first ref `req-00c4c881-36e0-4682-aa0c-83270508b516`; resend returned the same ref with 1 job/1 delivery/1 request; repeat customer new request `req-0a18ec66-487c-4b9d-b244-3c9dbbd3df37` opened a second job awaiting review (2 jobs/1 delivery/2 requests); original job closed with local acceptance.
- Film: 82.88 s, 1760x990, 25 fps, 2,072 frames; 74 caption cues in a fixed 440x990 rail; evidence panels switch at cue boundaries. Media SHA-256 `297a8c47039184bd30a44ac542e9d313e7b0fb2423d272179d51802f7712ff62`.
- Local checks: `make verify` 821/821 + 4/4 mutants + repository check; `make verify-browser` 10/10; customer-site test 1/1; media check PASS; page axe 4/4 and playback PASS.
- Independent QA/claims: PASS after one revision (stale review file and four Low documentation items fixed; media unchanged); record at `docs/reviews/walkthrough-claims.md`.
- Published: release commit `697a4c031ec9b7e7b0632b374627d771ed4a3193` on `main`; annotated tag `v2.0.2` and GitHub release at that commit. Branch CI 51153539895 and main CI 51153820601 passed (verify + browser); Pages run 51153817510 built and deployed `697a4c0`. Live MP4, narration MP3, poster, VTT and transcript hashes match the repository. `v2.0.0` and `v2.0.1` tags/releases unchanged.
- Final evidence bookkeeping: this verification is recorded in a docs-only follow-up commit on `main`; tag `v2.0.2` stays at `697a4c0`.

## v2.0.1 plain-English walkthrough (superseded 22 December 2026)

- Branch: `feat/v2-plain-english-video` from `main` at `c8e4f62`; tag `v2.0.0` remains untouched.
- Script gate: 207 words, independent read PASS after one revision, humanizer pass recorded.
- Capture: fresh synthetic local workspace, reference `req-fb023105-c576-49fe-8600-f445138ccb70`; accepted to first staff action 837 ms, approved to local acceptance 348 ms, acceptance to closed 469 ms, accepted to closed 1,654 ms; replay left 1 job, 1 delivery, 1 request.
- Voice: approved v1 voice setup unavailable; neutral macOS narration fallback used; no v1 audio or images reused.
- Media: `docs/media/v2/demo.mp4` 79.076 s, 1920x1080 24 fps, H.264/AAC, 22 captions, poster/VTT/transcript; local checks and two full decodes pass. Final media SHA-256 `e11f9ffdcbd2755ec37ce7c3e4efb43c0f51ddd510342a8f30c21d5d48ec1ca4`.
- Pages: `docs/index.html` now the v2 landing page; old film archived at `docs/v1.html` as history.
- Local checks: `make verify` 821/821 tests + 4/4 mutants + repository check; `make verify-browser` 10/10; customer-site test 1/1; page axe 4/4; browser playback and MP4 range check PASS; media check PASS.
- Independent QA/claims: PASS after one revision (stale QA media numbers and limits-card wording fixed before final render); record at `docs/reviews/walkthrough-claims.md`.
- Published: release commit `a45ae62d053a3dfaeca9db1979e5a840ca83811f` on `main`; annotated tag and GitHub release `v2.0.1` at that commit. Branch CI 51146032436 and main CI 51146723902 passed (verify + browser); Pages build 1493541866 built and deployed `a45ae62`. Live page/video/poster/transcript hashes match the repository; live MP4 is `video/mp4`, range 206. `v2.0.0` tag and release unchanged at `c8e4f62`.
- Final evidence bookkeeping: this QA/checkpoint verification is recorded in a docs-only follow-up commit on `main`; tag `v2.0.1` stays at `a45ae62`.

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
- [x] IR-14 frozen AI evaluation: 70 cases frozen; rules-first decision. qwen3:4b improved present fields by 0.76pp vs +10pp required, filled 59/148 null cells vs 2 rules, unsafe errors 6 vs 3. No model in runtime.
- [x] IR-15 operations and security: request-log redaction, metric timings, encrypted backup/restore, dry-run retention, 120-request load smoke and synthetic HTTP journey recorded. At-rest remains unverified without a host.
- [x] IR-16 Tier B status recorded as blocked: no host, HTTPS route, provider credentials, test mailbox or deploy/send approval supplied. No live step attempted.
- [x] IR-17 front door, reviews and gate: README/guides humanizer pass; six screenshots; code/security final PASS (0 B/H/M/L); QA/claims PASS (0 High/Medium; stale count fixed); clean clone b7eaf24 passed 819 Node tests, 10 Playwright runs and 4/4 mutations. No release published; owner approval not supplied.

## Candidate state

- Tier A gate passed at `39d58a5`; Tier B was verified at `f7e00d8` on a free temporary path.
- Tier B used Gmail SMTP, a Serveo free HTTPS tunnel, a separate pinned staging workspace and one external disposable test mailbox. Public HTTPS enquiry -> staff approve -> Gmail acceptance -> received message -> closed job completed.
- Received source SHA-256 `204f8bf1783ce3e6048f8d75170dc284c192812bdde75e880bd4756b1fb00809`; DKIM cryptographically passed; sending IP `209.85.128.43` is in Gmail's published SPF range; DMARC aligns. The receiver did not supply Authentication-Results, so those checks were independent.
- Replay and identical duplicate returned the original reference with deliveries 1 -> 1 and jobs 1 -> 1.
- Free tunnel URL was temporary and had no edge bot service; live provider timeout was not forced (unit/integration tests cover timeout quarantine).
- Temporary Gmail App Password setup file and staff password file were deleted. Revocation through Google requires fresh user verification and was not completed by automation.
- No push, tag, release, public durable deployment or DNS change was performed.

## Next action

Owner approval to publish the verified v2.0 candidate: merge/push, tag, release and update Pages, with the free temporary staging path and limits stated truthfully. FD-02 remains deferred.
