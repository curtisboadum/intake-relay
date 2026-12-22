# Walkthrough independent QA and claims review

Reviewer: separate fresh-context review session (`ses_d60de6059ffeOztpGDTyJcXYuc`), read-only.
Date: 22 December 2026.
Scope: `docs/media/v2/demo.mp4`, poster, VTT, transcript, script, capture/audio/caption evidence, Pages landing page, archived v1 page, README, changelog and package version.

## Verdict

**PASS** after one revision. No High or Medium findings remain.

## First read: REVISE

Findings:

1. **Medium, fixed:** `docs/evidence/v2/walkthrough-qa.md` carried file-size and bitrate numbers from an earlier render. FFprobe showed the final file was 8,067,545 bytes and format bitrate 816,179 b/s, not 7,637,972 bytes / 772.7 kb/s.
2. **Low, fixed:** `docs/media/v2/demo-script.md` still said “Not yet recorded” after recording; the status now records that the script was finalised before recording and recorded on 22 December 2026.
3. **Low, publication gate:** “v2.0.1 is published” and the release link necessarily precede the actual release in the pre-publication tree. The reviewer confirmed the QA record did not claim remote verification early; publication was held until PASS.
4. **Low, fixed:** the limits card line “The limit is part of the claim.” read like QA copy. It was replaced with “Tested locally only; no live send was used for this check.”
5. **Low, kept:** small timestamp/reply-preference text remains inside the captured staff job panel. The persistent local-test banner above it resolves any ambiguity, and the text is genuine capture context.
6. **Low, kept:** `tier-b-evidence.md` discloses exploratory synthetic sends before the clean final journey. The film's “One made-up message” claim describes the clean final staging journey, and the evidence remains linked.

Fixing the Medium finding and the limits wording required one final re-render so the evidence, media hash and QA numbers all agree. The old render's `a08a7f…` hash was replaced by `e11f9ff…`; no narration, captions or capture data changed.

## Final read: PASS

Re-verified read-only against final artifacts:

- Final MP4: 8,093,948 bytes, SHA-256 `e11f9ffdcbd2755ec37ce7c3e4efb43c0f51ddd510342a8f30c21d5d48ec1ca4`, 79.076146 s, 1,897 frames, format bitrate 818.9 kb/s (video 640.0 kb/s, audio 173.5 kb/s). QA record matches.
- `node scripts/check_v2_walkthrough.mjs`: `ok: true`.
- `node scripts/check_v2_pages_accessibility.mjs`: `ok: true`; 4/4 page/viewport checks, 0 axe violations, playback loaded and advanced, MP4 range 206.
- Inspected all six caption contact sheets covering all 22 cue midpoints from the pre-limits-tweak render, plus regenerated `sheet-5.png` and full-size `t-63.50.png` for the changed limits card. The reviewer confirmed other sheets were unaffected by the single-card wording change, and the caption/decode checks re-ran green on the final file.
- Audience language: no forbidden implementation terms in the film or landing page. The narration and labels remain plain English for a non-technical service-business owner.
- Truth: local capture is labelled “Saved locally for testing. No email was sent”; the separate online test is limited to one made-up message through Gmail to a throwaway test inbox over a temporary secure web address, with no real customer, paid provider or permanent public website; no live unclear-outcome test is claimed; repeat/new-request and timeout safety claims match the v2 source and tests.
- Story: problem first, then send once → reference → one job → staff approve exact reply → local recorded delivery → closed job, with repeat and limits.
- No v1 voice or images are reused. The v1 page is clearly labelled history and links back to v2.
- README and landing page put the v2 film near the top; every local link and media reference resolves. Remote CI/Pages were left for after publication and were not falsely claimed.

## Review limits

- The reviewer inspected every caption-midpoint contact sheet, six full-size key frames, the poster and both page screenshots, not continuous video playback.
- Audio was assessed from VTT, Whisper transcript, loudness, silence and metadata; no human listening was performed.
- No audience or comprehension test was performed, and none is claimed.
- The reviewer did not run the full repository/browser suites; the integrator ran them separately (see `docs/evidence/v2/walkthrough-qa.md`).

## Housekeeping completed after PASS

- This review file was added at the path referenced by the QA record.
- Remote CI, Pages build, live video hash and the GitHub release were verified only after publishing, and reported with the release.
