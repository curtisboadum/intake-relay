# Intake Relay v2.0 walkthrough: QA and claims record

Date: 22 December 2026. Version: v2.0.2 (Codex-method replacement with ElevenLabs `Curtis Clone`).

## Result

`docs/media/v2/demo.mp4` is an **82.88-second** plain-English walkthrough of Intake Relay v2.0. It uses:

- the approved ElevenLabs `Curtis Clone` narration with the locked settings, generated in one continuous request;
- one continuous 1320x990 local-capture take on the left, with five evidence panels cut in at narration cue boundaries;
- a fixed 440x990 right-hand caption rail, **74 cues, four words maximum per cue**, timed from ElevenLabs character alignment;
- 1760x990, 25 fps, 2,072 frames, H.264 High yuv420p, AAC 48 kHz mono, faststart.

| File | Bytes / size | SHA-256 |
| --- | --- | --- |
| `docs/media/v2/demo.mp4` | 5,204,838 bytes / 4.96 MiB | `297a8c47039184bd30a44ac542e9d313e7b0fb2423d272179d51802f7712ff62` |
| `docs/media/v2/demo-poster.png` | 466,514 bytes, 1760x990 | `7fd635fae44481e77c7e4aed9cd8f493464f90b0024b4b3c219261e3bebe06d0` |
| `docs/media/v2/demo-narration.mp3` | 1,314,106 bytes, 82.059 s | `ba99e3482fd330968da50030249bd32348bffbd25468243e5ad177c078df4f67` |
| `docs/media/v2/demo.vtt` | 74 cues | `5b2b83cafdda8cae8f99022c1d3e1d00bc1da0b8099264d15941c26940c10a2a` |
| `docs/media/v2/demo-transcript.txt` | 215 words + timings | `2a124e971334801ca31e46b90ff6402af79f1a1650a4bba5fa8029a4769de88d` |

Format bitrate: 502.4 kb/s overall (video 337.9 kb/s, audio 158.2 kb/s).

## Codex recording method

The v2.0.1 cut broke the rules established for the first recordings. This version follows them:

1. **Curtis's cloned voice, not a neutral voice.** Approved ElevenLabs `Curtis Clone`, locked settings, one continuous generation request.
2. **Four words maximum on screen.** 74 caption cues; the longest cue has four words; every cue is in the same fixed right-hand rail.
3. **One continuous screen take.** A 1320x990 Playwright recording of the real v2 local flow. Browser actions were scheduled against the caption timeline; logged lateness was 0-4 ms across 18 actions.
4. **Fit the screen to the narration, not the narration to a slideshow.** Evidence panels start exactly at the relevant caption cue boundaries; the caption timing comes from ElevenLabs character alignment. No approximate Whisper timing is used in the cut.
5. **Builder voice, natural script.** First-person narration, 215 words, no em dashes or ellipses, humanizer pass and an independent script read before recording.

## Script and language gate

- Final narration: **215 words** (target 150-225), 1,183 characters.
- Caption grouping: 9 groups, **74 cues**, each **<= 4 words**; joined cues equal the narration exactly.
- Independent read before recording: **PASS** with no findings. It checked word/cue counts, plain English, first-person cadence, pronunciation risks, and claims against the v2 evidence and tests.
- Humanizer five-stage pass: `docs/evidence/v2/walkthrough-humanizer.md`. `layer_a.py inspect` found zero invisible marks; `surface_scan.py` left one weak forced triad in the required three-part limit; no strong candidates.

## Voice gate and audio

The credential was read from the macOS Keychain in memory and never printed. The gate checked:

- account: tier `creator`, status `active`, overage extension disabled;
- credit limit 151,090; 5,327 used; **145,763 remaining** before generation;
- voice ID `3BmJa2CD7Ot7CF2vo1Zy`, name `Curtis Clone`, category `professional`, owned by the account, `fine_tuned` for `eleven_multilingual_v2`;
- locked settings from Curtis's approved Voice Clone Settings reference: stability 0.6, similarity boost 0.9, style 0.0, speaker boost on, speed 1.1.

Generation: one request (`with-timestamps`, `eleven_multilingual_v2`), 1,183 characters, API character-cost header 521, request ID recorded in `docs/evidence/v2/walkthrough-audio.json`. Output: 82.059 s MP3; alignment spans 1,183 characters, 0.000-82.059 s. Video adds 0.8 s of tail hold, total 82.88 s.

Audio checks on the final MP4:

- Integrated loudness **-20.00 LUFS**; true peak **-1.82 dBTP**; loudness range 3.40 LU; no clipping.
- Silence scan of the narration MP3 (`-35 dB`, 0.55 s threshold): natural sentence/clause pauses only. Two pauses exceed 0.75 s: 0.916 s after the opening sentence and 0.891 s before the closing summary. **Between speech in the narration MP3, no pause exceeds 1 s.** The film adds an intentional 0.8 s tail hold after the voice ends. Single request means no spliced-clip seams.
- Whisper `base.en`: an unprompted pass and a vocabulary-primed pass were compared with the script. The primed pass confirmed “fixed this”, “enquiry” and “test inbox”. Remaining differences are ASR-only wording: “fix” for “fixed”, “inquiry”, “testing box”, and in the primed pass “That proves” for “then approves”. The ElevenLabs alignment text is the reviewed script; no caption text comes from Whisper.
- No human listening was performed by the agent. The user can listen to the MP3 or film. Machine checks do not claim to replace a human ear.

## Continuous take and measured run

Evidence: `docs/evidence/v2/walkthrough-run.json`, `scripts/record_v2_take.mjs`. The take is a fresh private local-capture workspace, synthetic Alder & Pine profile, Jordan Miles (`jordan.miles@example.test`, `07700 900101`), Chromium 1320x990 at 25 fps.

- Source take: 52.72 s VP9, SHA-256 `0df4554fcdd69ee54d0a710a73ce3780951034d5a3758d1bc974d57cccf7bd57`. Magenta pre-roll marker frames 1-6; the cut starts at source frame 7, where the marker has gone and voice time 0 begins.
- First reference: `req-00c4c881-36e0-4682-aa0c-83270508b516`.
- Immediate resend reference: the same reference. Counts after the resend: **1 job, 1 delivery, 1 request, 1 request alias**.
- Repeat customer's new request: `req-0a18ec66-487c-4b9d-b244-3c9dbbd3df37`, a separate job `awaiting_review`. Counts afterwards: **2 jobs, 1 delivery, 2 requests, 1 alias**.
- Original job: `delivery.accepted`, then `job.closed`; audit actions include `request.created`, `job.approved`, `delivery.queued`, `delivery.accepted`, `job.closed`, `request.duplicate_blocked`.
- Local `capture/` contains one file; `liveEmail: false`; this is not provider acceptance, inbox receipt, a human usability study or a customer outcome.

Persisted timings from this capture are **narration-scheduled**, not response-time measurements: accepted to first staff action 12,931 ms; approval to local acceptance 41 ms; acceptance to closed 10,377 ms; accepted to closed 23,349 ms. The film makes no speed claim.

## Edit decision list and visual alignment

| Left-pane source | Frames | Time | Content |
| --- | ---: | --- | --- |
| continuous take | 1,281 | 0.00-51.24 s | form → reference → staff sign-in → one job → exact approval → local record → closed job → resend → new request → two jobs |
| evidence panel `p7a` | 65 | 51.24-53.84 s | separate online test title |
| evidence panel `p7b` | 171 | 53.84-60.68 s | made-up message → Gmail → throwaway inbox; temporary secure address |
| evidence panel `p7c` | 142 | 60.68-66.36 s | same flow + no real customer, no paid provider, no permanent public website |
| evidence panel `p8a` | 266 | 66.36-77.00 s | unclear outcome → held for a person → not sent again; tested locally only, no live test |
| evidence panel `p8b` | 147 | 77.00-82.88 s | closing summary with recorded closed-job frame |

Total: 2,072 frames. Caption rail map: 74 cue panels plus one tail panel; every cue starts/ends in the same rail.

## Captions and frames

- `docs/media/v2/demo-captions.json` and `docs/evidence/v2/walkthrough-captions.json` hold all 74 cues, 25 fps start/end frames, sections and word counts.
- Max words per cue: **4**. Minimum cue duration: **0.72 s** (18 frames). Maximum script-to-caption start offset: **-0.249 s** after the Codex readability adjustment; most cues are within a few frames of the ElevenLabs character start.
- 75 rail panels were rendered and measured at 440x990; all captions sit inside the safe area. No text overflow.
- All 74 cue-midpoint frames were extracted from the final MP4 into nine 3x3 contact sheets and inspected. Every caption matches the rail; actual visual states line up with the spoken steps, including: form filling during “the customer fills in the form once”; receipt at “and gets a reference”; staff job during “one job”; local delivery at “saved locally”; close at “close the job”; same highlighted reference at “same reference”; two jobs at the repeat/new-request section; panels switching at the exact cue frames.
- Full-size frames were inspected for the form, receipt, review, delivery, closed job, two-job list, all five evidence panels and the closing panel.

## Media checks

Command: `node scripts/check_v2_walkthrough.mjs`: **ok: true**.

- FFprobe: 82.88 s; 1760x990; 25 fps; 2,072 frames; H.264 High yuv420p; AAC LC 48 kHz mono; 5,204,838 bytes; format bitrate 502.4 kb/s.
- Two full video decodes to `framemd5`: zero errors, 2,072 frames each, identical hashes. Full audio/video null decode: no errors.
- Faststart: `moov` precedes `mdat`.
- Poster: 1760x990 PNG, frame at 32.90 s (“is saved locally”, delivery Accepted, top pill “Saved locally for testing · no email sent”).
- V1 separation: `docs/media/demo.mp4` SHA-256 `a306610e38aab5b60c2ff6992c640989d09ffb011af7eb0fd5409f70a541fae9`; no v1 audio or images are reused.
- Run evidence asserts `synthetic: true`, `liveEmail: false`, one-job resend counts, separate new job, accepted local delivery and closed original job.

## Pages accessibility and link checks

Command: `node scripts/check_v2_pages_accessibility.mjs`: **ok: true**.

- v2 landing and v1 history page, desktop 1440x1000 and mobile 390x844: **4/4 passed**, 0 axe WCAG 2 A/AA, 2.1 AA and 2.2 AA violations; 0 horizontal overflow; 0 broken images.
- Browser playback: video loaded at 1760x990, duration 82.88 s, `readyState` 4, advanced during muted playback.
- Local MP4 range request: HTTP 206, `video/mp4`, 1,024 bytes.
- v2 landing embeds only `media/v2/demo.mp4`, links the narration MP3, has controls and no autoplay, and links `v1.html` as history.
- v1 history page keeps `media/demo.mp4`, carries “not evidence for v2.0” in its banner, and links back to v2.

## Claims matrix

| Spoken or visible claim | Evidence / disposition |
| --- | --- |
| Unanswered enquiry, repeat customer treated as a stranger, two people picking up one job. | Problem framing in `README.md` and v2 design; all names and data are fictional. |
| Customer fills in the form once and gets a reference. | Fresh take: first submit 201 with `req-00c4c8…`; visible receipt. |
| Only the team can open the staff inbox. | Staff auth required in every mode; take shows the password-masked sign-in and protected list. |
| One job with the customer's message and a prepared reply. | Visible job review in the take; approval queues the exact stored draft. |
| Staff read the reply, then approve the exact wording. | Take clicks “Approve and queue reply” on the shown draft; `job.approved` audit action. |
| Reply saves locally for testing; no email to a customer. | `walkthrough-run.json`: local-capture, `liveEmail: false`, one capture file; rail pill “Saved locally for testing · no email sent”. |
| Once the record is saved, the team can close the job. | Take closes the job after local acceptance; `Closed` and `Delivery Accepted` visible; `job.closed` in audit. |
| Immediate resend returns the same reference and still one job. | Take shows the same highlighted reference and staff list with one job; counts after resend 1 job, 1 delivery, 1 request. |
| Repeat customer can still ask for something new. | Take submits a different message under the same contact, gets a new reference, and staff list shows two jobs; second job `awaiting_review`. |
| Separate online test: one made-up message through Gmail to a throwaway test inbox over a temporary secure web address. | `tier-b-evidence.md`, `staging-receipt-headers.txt`, `staging-journey.json`: the clean final controlled journey sent one synthetic Morgan Hale message via free Gmail SMTP to a free Guerrilla disposable inbox over a temporary Serveo HTTPS tunnel, with received source and independent DKIM/SPF/DMARC checks. `tier-b-evidence.md` also discloses earlier exploratory synthetic sends. |
| No real customer, no paid provider, no permanent public website. | Same staging evidence: synthetic only, free accounts/tunnel, no custom domain or durable host. |
| Unclear reply outcome: held for a person, not sent again automatically; tested locally, not on a live run. | `tier-b-evidence.md` “Not verified or limited”; `tests/v2-domain.test.ts` timeout → uncertain, no auto-resend, explicit reconciliation; no live timeout induced. |
| Resending checked locally and in the separate online test. | Take resend and `staging-replay.json` (replay and identical duplicate returned original receipt, deliveries 1→1, jobs 1). |
| Speed/timing claims | None in narration or visuals. Persisted capture timings are labelled as narration-scheduled in this record and README. |

## Repository and application suites

Run locally on the feature branch after the media and documentation changes:

- `make verify`: **821/821 Node tests passed**, contract fragment parity ok, n8n workflows parity ok, repository check ok, **4/4 mutants killed**.
- `make verify-browser`: **10/10 Playwright runs passed** across desktop and mobile Chromium.
- `node --test scripts/check_customer_site.test.ts`: **1/1 passed**.
- `node scripts/check_v2_walkthrough.mjs`: **PASS**.
- `node scripts/check_v2_pages_accessibility.mjs`: **PASS**.

## Independent review, CI and publication

Independent QA/claims review: **PASS after one revision**. The first read found one stale review file and four Low documentation items; all were fixed, the media hashes did not change, and the reviewer confirmed PASS on the final documents and checks. The full disposition is in `docs/reviews/walkthrough-claims.md`.

## Publication verification

Release commit: `697a4c031ec9b7e7b0632b374627d771ed4a3193` on `main`. Annotated tag `v2.0.2` points to that commit.

- Branch CI (`feat/v2-codex-method-elevenlabs`), run [51153539895](https://github.com/curtisboadum/intake-relay/actions/runs/51153539895): **verify and browser passed**.
- Main CI, run [51153820601](https://github.com/curtisboadum/intake-relay/actions/runs/51153820601): **verify and browser passed** on `697a4c0`.
- Pages deployment, run [51153817510](https://github.com/curtisboadum/intake-relay/actions/runs/51153817510): **build, deploy and report passed**. The Pages builds API reports `status: built` and `commit: 697a4c031ec9b7e7b0632b374627d771ed4a3193`.
- GitHub release [v2.0.2](https://github.com/curtisboadum/intake-relay/releases/tag/v2.0.2): published 22 December 2026, target `697a4c0`; release URL returned HTTP 200.
- Earlier tags are unchanged: `v2.0.0` peeled commit `c8e4f62`, tag object `16119d46…`; `v2.0.1` peeled commit `a45ae62`, tag object `fddea26e…`. Their releases remain published.
- Live page `https://curtisboadum.github.io/intake-relay/` serves the v2.0.2 title and copy, the v2 walkthrough, `Curtis Clone` narration pill, `media/v2/demo.mp4`, narration MP3, poster, transcript, VTT and the `v1.html` history link.
- Live MP4: HTTP 200, `content-type: video/mp4`, `content-length: 5204838`, `accept-ranges: bytes`; downloaded SHA-256 `297a8c47039184bd30a44ac542e9d313e7b0fb2423d272179d51802f7712ff62`, identical to the repository file.
- Live narration MP3 SHA-256 `ba99e3482fd330968da50030249bd32348bffbd25468243e5ad177c078df4f67`, poster `7fd635fae44481e77c7e4aed9cd8f493464f90b0024b4b3c219261e3bebe06d0`, VTT `5b2b83ca…`, transcript `2a124e97…`; all match the repository files.

This verification section is recorded in a docs-only follow-up commit on `main`; tag `v2.0.2` remains at the verified release commit `697a4c0`. The follow-up was also checked by CI and the Pages build, with the same live media hashes.
