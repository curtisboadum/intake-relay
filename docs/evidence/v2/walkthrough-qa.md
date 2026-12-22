# Intake Relay v2.0 walkthrough: QA and claims record

Date: 22 December 2026. Status: local checks, independent QA/claims review and remote publication verification passed.

## Result

`docs/media/v2/demo.mp4` is a new **79.076-second** plain-English walkthrough of Intake Relay v2.0. It uses a fresh synthetic local capture, a fresh neutral local narration, burned-in captions, a separate poster, VTT and transcript. It does not reuse the v1.1.0 film's voice or images.

- Video: H.264 High, 1920x1080, yuv420p, 24 fps, 1,897 frames, 8.09 MB (7.72 MiB), faststart, AAC 48 kHz stereo.
- SHA-256: `e11f9ffdcbd2755ec37ce7c3e4efb43c0f51ddd510342a8f30c21d5d48ec1ca4`.
- Poster: 1920x1080 PNG, SHA-256 `8b334589f900c7007360d81a7498f1b163a89732efe04af69b7289b61f5556a4`.
- Captions: 22 cues, 207 words, first cue 0.37 s, last cue ends 76.644 s, monotonic and inside the film.
- Transcript and VTT are committed beside the film; the narration transcript is in `docs/media/v2/demo-transcript.txt`.

## Script and language gate

- Final narration: **207 words** in `docs/media/v2/demo-narration.txt` (target 150-225), 79.076 s (target 60-90).
- The script was written and labelled before recording in `docs/media/v2/demo-script.md`.
- Independent read before recording: **PASS** after one revision. The first read found no factual overclaim and three Medium audience-wording issues (staging jargon, “disposable test mailbox”, and test jargon on the limits card). All three were revised and re-read. A final metadata word-count correction was confirmed PASS.
- Humanizer five-stage pass: `docs/evidence/v2/walkthrough-humanizer.md`. `layer_a.py inspect` found zero invisible/format marks; `fact_diff.py` reported no dropped, added or changed facts; `protected_spans.py check` returned `ok`.
- The new Pages and README prose were scanned. Only weak, intentional candidates remain, listed in the humanizer report.

## Voice gate and audio

The existing v1.1.0 voice setup was not used. No permitted provider credential or voice identifier was available in the execution environment; no secret was read or printed. Under the brief's fallback, the film uses a **fresh neutral local synthetic narration**:

- engine: macOS `say`;
- voice: Daniel (English UK), 170 words per minute;
- label: neutral local synthetic narration, not the v1.1.0 voice or recording.

Audio checks on the audio extracted from the final MP4:

- Whisper `base.en` transcript compared with the 207-word script: 209 of 210 normalised word matches; the only difference is script “two” transcribed as “2”. The words and order otherwise match.
- Integrated loudness: **-19.55 LUFS**; true peak **-3.09 dBTP**; loudness range **2.40 LU**; no clipping.
- Leading silence 0.458 s; tail hold 2.362 s after the final word. Scene pauses run 0.69-0.88 s.
- No human listening was performed. The checks are machine transcription, loudness, timing and A/V decode checks; this limit is not hidden as a listening claim.

## Captions and frames

- `docs/evidence/v2/walkthrough-captions.json` records all 22 cues and timings.
- Caption text was generated from the reviewed 207-word script, timed from per-scene Whisper word timestamps, and verified against the final MP4 audio and frames.
- Every cue midpoint was extracted from the final MP4 and inspected in six 2x2 contact sheets. Additional full-size frames were inspected at 10.25, 16.70, 28.50, 31.80, 36.80 and 58.50 s.
- A first render exposed one overlap during the review-to-draft transition and two layout defects on the separate-online-test card and local-delivery crop. The transition and crop were corrected, the card selector was fixed, and the final MP4 was re-rendered and re-decoded. A blank midpoint frame from the second render was also traced to the transition boundary and corrected before the final render.
- After the independent review, the limits card's meta line (“The limit is part of the claim.”) was replaced with the plainer “Tested locally only; no live send was used for this check.” The film was re-rendered once more; all six contact sheets (22 cues) and full-size key frames were regenerated from the new MP4. The changed limits sheet and full-size frame were re-inspected, and the independent reviewer confirmed the other sheets were unaffected.
- Final checks: 22/22 cue-midpoint frames show the matching caption; no caption is clipped, overlapped or outside the safe area.

## Fresh capture run and measured numbers

Evidence: `docs/evidence/v2/walkthrough-run.json` from `scripts/capture_v2_walkthrough.mjs`.

- One fresh private local-capture workspace, synthetic Alder & Pine Home Services profile, customer Jordan Miles (`jordan.miles@example.test`, `07700 900101`), Chromium 1440x1000 at 2x.
- Reference: `req-fb023105-c576-49fe-8600-f445138ccb70`.
- Mode: local capture. The local `capture/` directory contained one file. `liveEmail: false`; this is not provider acceptance, inbox receipt, a human usability study or a customer outcome.
- Measured persisted event times from this captured run:

| Interval | Measured |
| --- | ---: |
| Form/customer accepted to first staff action | 837 ms |
| Staff approval to local capture acceptance | 348 ms |
| Local capture acceptance to job closed | 469 ms |
| Form/customer accepted to job closed | 1,654 ms |

These times include browser automation and screenshot capture. They are not human response times, an SLA or hosted performance.

- Replay check after closure: same-reference replay returned `200` and the original reference; an identical fresh request reference also returned the original reference. Counts after both: **1 job, 1 delivery, 1 request, 1 request alias**; one local capture file.
- Audit actions recorded: `request.created`, `job.approved`, `delivery.queued`, `delivery.accepted`, `job.closed`, `request.replayed`, `request.duplicate_blocked`.
- No password appears in the evidence. The staff sign-in frame shows only masked password bullets.

## Media checks

Command: `node scripts/check_v2_walkthrough.mjs` (saved summary in the publication verification below).

- FFprobe: duration 79.076146 s; 1,897 video frames at 24 fps; H.264 High 1920x1080 yuv420p; AAC LC 48 kHz stereo; format bitrate 818.9 kb/s (video 640.0 kb/s, audio 173.5 kb/s); 8,093,948 bytes (8.09 MB, 7.72 MiB).
- Two full video decodes to `framemd5`: zero errors, 1,897 frames each, identical frame hashes. Full audio/video null decode: no errors.
- Faststart: `moov` atom precedes `mdat`.
- Poster: 1920x1080 PNG, 456,142 bytes.
- V1 separation: `docs/media/demo.mp4` SHA-256 is `a306610e38aab5b60c2ff6992c640989d09ffb011af7eb0fd5409f70a541fae9`; it is not reused in the new film.
- Capture evidence asserts `synthetic: true`, `liveEmail: false`, local-capture mode, and unchanged counts after replay.

## Pages accessibility and link checks

Command: `node scripts/check_v2_pages_accessibility.mjs`.

- v2 landing and v1 history page checked with Playwright + axe at 1440x1000 and 390x844.
- Result: 0 axe WCAG 2 A/AA, 2.1 AA and 2.2 AA violations; 0 horizontal overflow; 0 broken images; 4/4 page/viewport combinations pass.
- The v1 archive initially produced one `link-in-text-block` axe violation on its banner link; an underline was added and all four checks re-ran green.
- v2 landing embeds only `media/v2/demo.mp4`, poster `media/v2/demo-poster.png`, has controls, no autoplay, and links `v1.html` as history.
- v1 history page retains `media/demo.mp4`, carries “not evidence for v2.0” in its banner, and links back to the v2 landing page.
- Local server range request for the MP4: HTTP 206, `video/mp4`, 1,024 bytes.
- Browser playback check on the landing page: video loaded with `readyState` 4 at 1920x1080, reported duration 79.076 s, and advanced to 1.026 s after 1.2 s of muted playback.
- Desktop and mobile page screenshots were inspected for layout.

## Claims matrix

| Spoken or visible claim | Evidence / disposition |
| --- | --- |
| An enquiry can go unanswered; a repeat customer can be blocked; two people can pick up the same job. | Problem framing in `README.md` and the v2 design. The film labels the example fictional. |
| Customer fills in the form once and gets a reference they can quote. | Fresh run `reference`; `src/v2/public/form.js`; captured form and receipt frames hashed in `walkthrough-run.json`. |
| Only the team can open the staff inbox. | Staff auth is required in every v2 mode (`v2-auth`, `v2-server`, browser tests). The film shows the protected sign-in with the password masked. |
| Inside is one job, with the customer's message and a prepared reply. | Captured inbox and review screens from the fresh run. |
| Staff check the reply, then approve the exact wording. | Captured approval of the displayed draft; persisted `job.approved`; approval queues the shown reply. |
| Here, the reply is saved locally for testing; no email goes to a customer. | `walkthrough-run.json`: `mode: local-capture`, `liveEmail: false`, one local capture file. Persistent on-screen label: “Saved locally for testing. No email was sent.” |
| Once that record is saved, the team can close the job. | Captured closed job after local acceptance; persisted `job.closed`; `canClose` requires accepted/failed delivery or rejection. |
| An immediate resend returns the same reference and no second job. | `walkthrough-run.json` replay: both replay forms returned the original reference; jobs/deliveries/requests stayed 1. |
| A repeat customer can still ask for something new. | `tests/v2-domain.test.ts`: “a repeat customer with a new request keeps one contact and opens a new job”. |
| Separate online test: one made-up message through Gmail to a throwaway test inbox over a temporary secure web address; no real customer, paid provider or permanent public website. | `docs/evidence/v2/tier-b-evidence.md`, `staging-receipt-headers.txt`, `staging-replay.json`, `staging-journey.json`. Gmail free account; free Guerrilla Mail disposable inbox; temporary free Serveo HTTPS tunnel. |
| The message was received in the throwaway inbox. | Staging evidence records the received message, SHA-256 and independent DKIM/SPF/DMARC checks. |
| No live test of an unclear reply outcome was run; resending was checked locally and in the separate online test; unclear-outcome safety was tested locally only. | `tier-b-evidence.md` “Not verified or limited”; staging replay evidence; `tests/v2-domain.test.ts` timeout/uncertain/no-auto-resend test; `tests/v2-smtp.test.ts`. |
| “No account. One clear form.” (visible callout) | The customer form has no customer login or account in `src/v2/ui.ts`. |
| Timing claims | No speed claim appears in the film. Measured times from the captured run are reported only in this record and the README, labelled as browser-automation capture times. |

## Repository and application suites

Run locally on the feature branch after the documentation and media changes:

- `make verify`: **821/821 Node tests passed**, contract fragment parity ok, n8n workflows parity ok, repository check ok, **4/4 mutants killed**.
- `make verify-browser`: **10/10 Playwright runs passed** across desktop and mobile Chromium, including keyboard completion, layout and axe checks.
- `node --test scripts/check_customer_site.test.ts`: **1/1 passed**.
- `node scripts/check_v2_walkthrough.mjs`: **PASS** (all media, decode, audio, caption and capture-evidence assertions above).
- `node scripts/check_v2_pages_accessibility.mjs`: **PASS** (4/4 page/viewport checks, browser playback and MP4 range request).

## Independent review, CI and publication

Independent QA/claims review: **PASS after one revision**; the first read's Medium finding (stale size/bitrate line) and the limits-card wording were fixed, the film was re-rendered, and the reviewer re-checked the final artifacts. The full disposition is in `docs/reviews/walkthrough-claims.md`.

## Publication verification

Release commit: `a45ae62d053a3dfaeca9db1979e5a840ca83811f` on `main`. Annotated tag `v2.0.1` points to that commit.

- Branch CI (`feat/v2-plain-english-video`), run [51146032436](https://github.com/curtisboadum/intake-relay/actions/runs/51146032436): **verify and browser jobs passed**.
- An earlier run on `30138cf` failed the repository check because the tracked storyboard template ended in `.html` and its font placeholders were treated as page links. Commit `a45ae62` renamed it to `scripts/v2_walkthrough_storyboard.html.tpl` and updated the renderer; repository check and all CI jobs then passed.
- Main CI, run [51146723902](https://github.com/curtisboadum/intake-relay/actions/runs/51146723902): **verify and browser jobs passed** on `a45ae62`.
- Pages deployment, run [51146720579](https://github.com/curtisboadum/intake-relay/actions/runs/51146720579): **build, report and deploy passed**. Pages build `1493541866` reports `status: built` and `commit: a45ae62d053a3dfaeca9db1979e5a840ca83811f`.
- GitHub release [v2.0.1](https://github.com/curtisboadum/intake-relay/releases/tag/v2.0.1): published 22 December 2026, target `a45ae62`; release URL returned HTTP 200.
- `v2.0.0` is unchanged: annotated tag object `16119d46c63cb76e686120662c04f18c120e8ac9`, peeled commit `c8e4f62eabdb2d99d9902821c4c57681c2bf0ef1`; its release remains published.
- Live page `https://curtisboadum.github.io/intake-relay/` serves the v2 title, `media/v2/demo.mp4`, the v2 poster, the local/online limits and the `v1.html` history link.
- Live MP4: HTTP 200, `content-type: video/mp4`, `content-length: 8093948`, `accept-ranges: bytes`; range request returned HTTP 206 for bytes 0-1023. Downloaded SHA-256 is `e11f9ffdcbd2755ec37ce7c3e4efb43c0f51ddd510342a8f30c21d5d48ec1ca4`, identical to the repository file.
- Live poster SHA-256 is `8b334589f900c7007360d81a7498f1b163a89732efe04af69b7289b61f5556a4`; live transcript SHA-256 is `8fcace6b2efd4519fcfeb56217e972ba5f304cd9db9615c3959954bc65b844f6`; both match the repository files.
- Live `v1.html` carries the v1.1.0 history title and the banner “not evidence for v2.0” while retaining `media/demo.mp4`.

This verification section was committed as a docs-only follow-up on `main`; tag `v2.0.1` remains at the verified release commit `a45ae62`. The follow-up commit was also checked by CI and the Pages build, with the same live media hashes.
