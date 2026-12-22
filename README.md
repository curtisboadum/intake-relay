# Intake Relay

A customer sends an enquiry, gets no acknowledgement, and sends it again. Two people can end up handling the same job. Or a genuine repeat customer is blocked because the system remembers their phone number. Intake Relay v2 keeps the customer, each request and each job separate so the team can review the work once and know what happened next.

**v2.0.2 is published.** [Watch the 83-second plain-English walkthrough](https://curtisboadum.github.io/intake-relay/) or open the [v2.0.2 release](https://github.com/curtisboadum/intake-relay/releases/tag/v2.0.2). Narrated in Curtis's ElevenLabs clone with captions of at most four words in a fixed rail. Tags `v2.0.0` and `v2.0.1` remain in place.

## Watch the v2.0 walkthrough

[![Watch the 83-second Intake Relay v2.0 plain-English walkthrough](docs/media/v2/demo-poster.png)](docs/media/v2/demo.mp4)

An 83-second walkthrough with a fictional customer, Jordan Miles. It shows the customer form, the reference, one protected staff job, approval of the exact reply, the local test record, the closed job, an immediate resend, and a repeat customer opening a separate job. No technical knowledge is assumed.

- [Watch the MP4](docs/media/v2/demo.mp4) · [Listen to the narration MP3](docs/media/v2/demo-narration.mp3) · [Read the transcript](docs/media/v2/demo-transcript.txt) · [Download captions](docs/media/v2/demo.vtt) · [Read the narration script](docs/media/v2/demo-script.md)
- [Walkthrough checks and capture evidence](docs/evidence/v2/walkthrough-qa.md)

The voiceover uses the approved ElevenLabs `Curtis Clone` and locked settings. The visual is one continuous 1320x990 local recording, cut to the narration for evidence panels. Captions sit in a fixed 440x990 right rail, four words maximum, timed from ElevenLabs character alignment.

The local footage is a test run: **the reply is saved locally for testing and no email is sent to a customer**. A separate online test sent one made-up message through Gmail to a throwaway test inbox over a temporary secure web address. It did not use a real customer, a paid provider or a permanent public website. No live test of an unclear reply outcome was run; resending was checked locally and in the separate online test, and the unclear-outcome safety was tested locally only.

## What v2 does

1. A customer submits the form. Browser and server use the same validation rules.
2. The service records or matches a **Contact**, creates a **Request**, and opens a **Job** awaiting review.
3. The same contact with a new request opens a new job. An identical request within 30 minutes returns the original job. Reusing a request reference with changed details returns a conflict.
4. One authenticated operator opens the protected inbox, reads the request and draft, then approves, rejects or closes it.
5. Approval queues one reply. A capture-mode worker records acceptance in a local `.eml` file. A timeout becomes `uncertain` and is never resent automatically.
6. The job can close only after a rejection or a terminal accepted/failed delivery. Every operator decision is in the audit trail; accepted delivery and worker recovery transitions are recorded on the delivery row plus acceptance events where implemented.

The direct Node 26 service, SQLite database and worker are the v2 path. n8n remains for the v1 demo and integration smoke checks.

## One local run

You need Node 26. No account, package install or network service is required for this path.

```bash
make v2-demo
```

Open the printed customer URL, use fictional details and an email ending in `.test`, then sign in to the printed staff URL with the temporary password shown in your terminal. Ctrl+C removes the temporary workspace.

A persistent workspace, encrypted backup, retention and migration commands are in [the pilot guide](docs/pilot.md).

## Measured local result

These measurements come from [one automated synthetic journey](docs/evidence/v2/operator-journey.json) on 22 December 2026: HTTP form submission, staff sign-in, approval, capture acceptance and closure. It was not a human usability session or a real customer outcome.

- Customer accepted: 11 ms from script start.
- Staff signed in: 36.49 ms.
- Staff approved: 39.67 ms.
- Capture delivery accepted: 66.57 ms.
- Job closed: 67.53 ms.
- Persisted intake-to-first-staff-action time: 32 ms for this one run.

A separate [bounded load smoke](docs/evidence/v2/load-smoke.json) sent 120 synthetic requests at concurrency 12: 120 responses were `201`, p50 latency was 5.95 ms and p95 was 21.38 ms on an Apple M4 Pro with Node 26.13.1. This is one local run, not an SLA or hosted capacity claim.

The [walkthrough take](docs/evidence/v2/walkthrough-run.json) came from a fresh synthetic local workspace on 22 December 2026. Its timings include narration-scheduled pauses, so they are not response-time measurements. It recorded:

- One closed job with local capture acceptance and no customer email.
- An immediate resend returning the same reference. Counts stayed at 1 job, 1 delivery and 1 request.
- A repeat customer's separate request opening a second job awaiting review. Counts became 2 jobs, 1 delivery and 2 requests.

## Verified and not verified

| Capability | Status |
| --- | --- |
| Public v2 form, shared validation, retry-safe request reference | **Real, local browser-tested** |
| Contact/Request/Job/Appointment model, repeat business and conflict handling | **Real, tested against SQLite** |
| Protected staff inbox, approval, rejection, closure and audit trail | **Real, local capture mode** |
| Capture delivery and timeout quarantine | **Real, local file transport** |
| v1 database migration | **Tested on synthetic v1 data; imported jobs are read-only and create no mail** |
| Staff authentication | **Real; required in every mode; missing configuration fails startup** |
| Browser E2E and automated WCAG 2.2 AA checks | **10 Playwright runs pass on desktop and mobile Chromium, including keyboard-only completion; axe is not a manual audit** |
| Metrics, encrypted backup, restore and retention | **Local tests and evidence** |
| Real email provider acceptance and inbox receipt | **Verified 22 December 2026 through Gmail SMTP to an external free test mailbox; received source hash and DKIM/SPF/DMARC checks recorded** |
| Public HTTPS staging | **Verified on a temporary free Serveo HTTPS tunnel; not a durable production hostname** |
| Production staff identity provider | **Not part of v2; one local password-authenticated operator only** |
| Human operator usability | **Not tested with a person** |
| Host disk encryption / database at rest | **Not verified; depends on the chosen host** |
| Runtime AI assistance | **Rules-first. The frozen 70-case evaluation rejected local qwen3:4b from the runtime path (see report)** |

## AI decision

A frozen set of 70 synthetic enquiries was scored before comparing `qwen3:4b` with a rules baseline. All 70 model responses were valid JSON. Present-field extraction improved by 0.76 percentage points against a predeclared 10-point requirement; 59 of 148 absent fields were filled against 2 for rules; unsafe errors rose from 3 to 6. The v2 intake path therefore stays rules-first and excludes the model. Intake and approval remain deterministic; see the [evaluation report](docs/evidence/v2/ai-evaluation.md).

## Limits

- v2 is one business, one operator and one process with local SQLite. There is no horizontal scaling or shared session store.
- Capture mode accepts reserved `.test` email addresses only. The local transport is not evidence of provider acceptance or inbox receipt.
- A timeout is recorded as uncertain. An operator must reconcile it from external evidence before closing the job.
- v1 migration preserves stored rows. It cannot recover a legitimate request that v1 suppressed and never saved.
- The v1 778-test path remains intact. Its contact-wide suppression still applies when someone runs the v1 demo; v2 routes do not use it.
- The form does not accept attachments. Do not submit real customer data to a local or staging run.
- Retention is explicit and destructive only with `--apply`. Encrypted backups need a separately held 32-byte key; this repository does not manage that key.
- No paid provider account, custom domain, DNS change or durable public deployment is included. The verified staging path used a free temporary tunnel and disposable mailbox.

## Checks

```bash
make verify           # legacy + v2 Node tests, parity, mutations, repository checks
npm ci --ignore-scripts
npx playwright install chromium
make verify-browser   # desktop + mobile Chromium, keyboard/layout checks and axe scans
make v2-load-smoke
node scripts/check_v2_walkthrough.mjs   # FFprobe, two full decodes, audio, captions and capture evidence
```

The v2 runtime uses Node built-ins. The full `make verify` suite also exercises the legacy v1 checks, so it needs git, `python3` and Poppler `pdftotext` on `PATH` in addition to Node 26. Browser checks are a separate command and CI job with pinned `playwright` and `@axe-core/playwright` versions in `package-lock.json`.

Evidence by slice is in [docs/evidence/v2](docs/evidence/v2). `docs/media/v2` contains the [83-second v2.0 walkthrough](docs/media/v2/demo.mp4), its [poster](docs/media/v2/demo-poster.png), [narration MP3](docs/media/v2/demo-narration.mp3), [captions](docs/media/v2/demo.vtt), [transcript](docs/media/v2/demo-transcript.txt) and the earlier synthetic screenshots. The walkthrough uses a fresh continuous local take with synthetic data and an ElevenLabs `Curtis Clone` narration; the [walkthrough QA record](docs/evidence/v2/walkthrough-qa.md) lists the run, checks and limits. The earlier AI-voiced v1.1.0 film is kept on the [history page](https://curtisboadum.github.io/intake-relay/v1.html); its narration and images are not evidence for v2 and were not reused.

## Documents

- [Walkthrough checks and capture evidence](docs/evidence/v2/walkthrough-qa.md)
- [Walkthrough narration script](docs/media/v2/demo-script.md)
- [Walkthrough transcript](docs/media/v2/demo-transcript.txt)
- [Pilot guide](docs/pilot.md)
- [v2 security model](docs/v2-security.md)
- [v2 operations](docs/v2-operations.md)
- [Tier B staging evidence](docs/evidence/v2/tier-b-evidence.md)
- [Frozen AI evaluation and rules-first decision](docs/evidence/v2/ai-evaluation.md)
- [v2 evidence](docs/evidence/v2)
- [v1.1.0 evidence](EVIDENCE.md)
- [v1 limits](docs/limits.md)
- [v1 security model](docs/security.md)

## v1 history

Versions 1.0.0 and 1.1.0 remain available with their tags, releases, walkthrough and evidence. `make demo`, the n8n workflow pair, the PDF and CRM simulators, and the earlier customer-site check are kept for reference. They are not the v2 pilot path.

## Licence

The MIT licence covers the original code and workflow JSON. Earlier recordings include an AI version of the author’s voice; the code licence excludes narration. The v2.0 walkthrough uses a fresh narration from Curtis's own ElevenLabs `Curtis Clone` and does not reuse the v1.1.0 audio or images. Third-party terms are in [the v1 security notes](docs/security.md).
