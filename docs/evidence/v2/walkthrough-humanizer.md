# Walkthrough humanizer pass

Date: 22 December 2026
Scope: the v2.0.2 replacement narration (`docs/media/v2/demo-narration.txt`, `docs/media/v2/demo-script.md`, `docs/media/v2/demo-transcript.txt`), new copy in `docs/index.html`, and changed walkthrough copy in `README.md`.

## 1. Brief

- Mode: business dominant, technical secondary.
- Ownership: project-authored, in Curtis's first-person builder voice. No third-party disguise or detector-evasion request.
- Audience: a small service-business owner with no technical background, listening on first play.
- Voice constraints: casual spoken cadence in the approved ElevenLabs `Curtis Clone`; contractions and short flowing sentences; commas and periods for pacing; no em dashes, ellipses, colons or parentheses that make the clone pause in the wrong place.
- Protected spans: product name `Intake Relay`, `Gmail`, the local label (`saved locally for testing`, no customer email), the separate-online-test limits, the no-live-test limit, file paths, commands and recorded numbers. Facts and evidence scope were protected, not decorative wording.

## 2. Invisible-mark hygiene

`layer_a.py inspect` found **zero** suspicious characters in the narration and README. No cleaning was needed, so protected spans were untouched.

## 3. Surface pass

The new script was written in spoken clauses from the start, then scanned with `surface_scan.py`. One weak `forced_triad` candidate remains in the required three-part limit: “a permanent public website, a real customer, or a paid provider.” Kept because each item is a separate factual limit from the staging evidence, not decorative rhythm.

The closing line uses three short outcome phrases plus the record. Kept: it is the spoken summary of the demonstrated sequence.

The script avoids em dashes, ellipses, parentheses, numerals, quotes and non-ASCII punctuation. `version two` is spelled out. Homographs (`close`, `live`, `reads`, `record`) are in unambiguous context; the same phrases were safe in the previous recording.

README scan leaves only the two pre-existing weak candidates: technical use of “key” in the backup limit and a typographic apostrophe in the licence sentence. Both are deliberate.

## 4. Discourse audit

Mode matrix used: business with technical dimensions only where the narration explains a product state.

| Dimension | Observation | Disposition |
| --- | --- | --- |
| EVT (causal chain) | Problem → form and reference → one staff job → exact approval → local record → closed job → resend → repeat customer → separate online test → limit → summary. | Keep. The sequence is the product behaviour. |
| PLT (unity/agency) | One thread follows one request; the repeat customer is the only branch and is demonstrated visually with a second job. | Keep. No invented subplot. |
| STR (structure) | Builder opens with the problem and the fix, then walks the screen from customer to staff to record, then the separate test and limits. | Keep. Limit appears before the closing claim. |
| REV (reveal) | The resend reference and the second job are shown after the closure, so the repeat behaviour is demonstrated rather than asserted. | Keep. |
| PER (perspective) | First-person builder: “Here's how I fixed this”, “I also ran”, “I tested”. The customer and team act in third person. | Keep. Matches the Codex recording rule that the builder explains the workflow. |
| SIT (message explicitness) | Local capture, separate online test and local-only unclear-outcome safety are named aloud and on screen. | Keep. Required for truthful scope. |
| SET / TMP / SOC | No sensory scene-setting, flashback or social network. | Skip as irrelevant to a short product walkthrough. |

No facts, names, dialogue, quirks or uncertainty were invented.

## 5. Verification report

### Verifiable

- Word count: **215** (150-225 target). Caption grouping: **74 cues**, every cue **four words or fewer**, joined cues equal the narration text exactly.
- Independent pre-recording read: **PASS** with no findings. It verified the mechanical counts, plain language, first-person cadence, pronunciation risks and every claim against `README.md`, `docs/evidence/v2/tier-b-evidence.md`, the old reviewed script and v2 tests.
- `layer_a.py inspect`: zero suspicious invisible/format characters.
- `surface_scan.py`: one weak forced triad in the factual limits; no strong candidates.
- Claims checked against `docs/evidence/v2/walkthrough-run.json`, the staging evidence and v2 tests; mapping is in `docs/evidence/v2/walkthrough-qa.md`.
- The local capture says “saved locally for testing, so no email goes to a customer”.
- The separate test says one made-up message through Gmail to a throwaway test inbox over a temporary secure web address, not a permanent public website, real customer or paid provider.
- The limit says the job is held for a person, not sent again automatically, tested locally, not on a live run.

### Best effort

- Short sentences, contractions and commas were chosen for first-listen understanding and clean ElevenLabs cadence.
- The clone was generated in one continuous request, not spliced clips, to avoid seam breaths and artificial gaps.
- Residual scanner candidate is retained with its reason above.

### Not established

- No human listening, comprehension test, audience response or editorial cold-read was performed by the agent. Audio checks are ElevenLabs alignment, Whisper transcription, loudness and silence measurements; the user can judge naturalness.
- This pass makes no claim about detector evasion, classifier labels or human authorship.
