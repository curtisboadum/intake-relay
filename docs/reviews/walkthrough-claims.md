# Walkthrough independent QA and claims review

Reviewer: separate fresh-context review session (`ses_d60b930eaffe1zHLr0Q7zegBtX`), read-only.
Date: 22 December 2026.
Scope: the **v2.0.2** Codex-method replacement: `docs/media/v2/demo.mp4`, poster, narration MP3, script, grouping, alignment, captions, continuous-take evidence, Pages landing page, README, changelog and package version.

## Verdict

**PASS** after one revision. No High or Medium findings remain.

## What changed from the rejected v2.0.1 cut

The v2.0.1 film used a neutral macOS voice, composed slideshow scenes and paragraph captions. The v2.0.2 replacement follows the rules established for the first Codex recordings:

- approved ElevenLabs `Curtis Clone`, locked settings, one continuous generation request;
- one continuous 1320x990 local screen take;
- fixed 440x990 right-hand caption rail, **74 cues, four words maximum**;
- captions timed from ElevenLabs character alignment, not approximate transcription;
- first-person builder narration, 215 words, 82.88 s total, 1760x990 at 25 fps;
- evidence panels cut in at exact narration cue frames for the separate online test and limits.

## First read: REVISE

Blocking finding:

1. **Medium, fixed:** `docs/reviews/walkthrough-claims.md` was still the v2.0.1 review (old 79.076 s / 22-cue numbers and old publication claims) while `docs/evidence/v2/walkthrough-qa.md` pointed to it as current. This file was replaced with the v2.0.2 review before publication.

Optional Low items, all fixed:

2. `walkthrough-qa.md` said “19 actions”; the take log has **18 actions**, lateness 0-4 ms.
3. `README.md` said “word alignment”; corrected to **character alignment**.
4. `walkthrough-qa.md` said no pause exceeds 1 s “on the final MP4”; the MP4 includes an intentional 0.8 s tail hold. Corrected to “between speech in the narration MP3”; final-film tail noted separately.
5. Whisper differences omitted the primed-pass ASR variant “That proves” for “then approves”; the QA/audio notes now list all ASR-only variants and make clear no caption text comes from Whisper.
6. The clean final online journey sent one made-up message, while `tier-b-evidence.md` also discloses earlier exploratory synthetic sends. The claims matrix now states the film refers to the clean final controlled journey.

No re-record or re-render was needed for these documentation corrections; media hashes did not change.

## Final review evidence

The reviewer verified read-only:

- `node scripts/check_v2_walkthrough.mjs`: `ok: true`.
- `node scripts/check_v2_pages_accessibility.mjs`: `ok: true`; 4/4 page/viewport checks, 0 axe violations, 0 overflow, 0 broken images, 1760x990 playback, 82.88 s duration, range 206.
- Final MP4: 5,204,838 bytes, SHA-256 `297a8c47039184bd30a44ac542e9d313e7b0fb2423d272179d51802f7712ff62`, 82.88 s, 1760x990, 25 fps, 2,072 frames, H.264 High yuv420p, AAC 48 kHz mono, faststart, two identical decodes, clean null decode.
- Poster: 466,514 bytes, 1760x990, SHA-256 `7fd635fae44481e77c7e4aed9cd8f493464f90b0024b4b3c219261e3bebe06d0`, byte-identical to the 32.90 s frame.
- Narration MP3: 1,314,106 bytes, 82.059 s, SHA-256 `ba99e3482fd330968da50030249bd32348bffbd25468243e5ad177c078df4f67`.
- Loudness: -20.00 LUFS, true peak -1.82 dBTP, LRA 3.40 LU.
- All **nine 3x3 contact sheets** covering all **74 cue midpoints** were viewed, plus the poster, six key full-size frames, both landing-page screenshots and extra boundary frames.
- Adjacent frames at every evidence-panel boundary (1280→1281, 1345→1346, 1516→1517, 1658→1659, 1924→1925) switch exactly at cue frames 46, 50, 56, 61 and 71.
- Caption rail: 75 panels (74 cues + tail), captions 34-406 px inside the 28-412 px safe area, no text overflow. Max 4 words, min duration 0.72 s, max start offset -0.249 s.
- Claimed visual states match the voice at inspected cue midpoints: form fill, receipt reference, protected staff job, approval, local accepted record, closed job, highlighted same reference, separate repeat-customer job, online-test flow, limits and closing record.
- Voice evidence matches the approved cloned profile and locked settings; single request; credit/overage gate recorded; no v1 audio or images reused; no human listening claimed.
- Local capture is labelled saved locally for testing with no customer email; the separate online test is correctly bounded; the unclear-outcome safety is described as locally tested only with no live test claim.
- README and Pages present the v2.0.2 film plainly; v1.1.0 remains separate history; no stale 79-second / 207-word / neutral-voice copy remains in current v2 copy.

## Review limits

- Still-frame/contact-sheet inspection only; no continuous playback and no human listening. Naturalness, comprehension and audience response remain unverified by a human.
- Remote CI, Pages build, live hashes and release verification occur only after publication and are reported with the release.
- The reviewer inspected the integrator's saved test logs for `make verify` (821/821, 4/4 mutants), browser (10/10) and customer-site (1/1); the integrator reran those suites locally.
