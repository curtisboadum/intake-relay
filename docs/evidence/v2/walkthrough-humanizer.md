# Walkthrough humanizer pass

Date: 22 December 2026
Scope: `docs/media/v2/demo-script.md`, `docs/media/v2/demo-narration.txt`, `docs/media/v2/demo-transcript.txt`, `docs/index.html` prose, and the new walkthrough text in `README.md`.

## 1. Brief

- Mode: business dominant, technical secondary (a product walkthrough for a non-technical small-business owner).
- Ownership: project-authored. No third-party disguise or detector-evasion request.
- Audience: someone who runs a small service business and has never heard of intake pipelines, SQLite, SMTP, APIs, webhooks, idempotency, deduplication windows, CSRF, Playwright or CI.
- Protected spans: product name `Intake Relay`, `v2.0` / `Version 2.0`, `Gmail`, the required local and separate-online-test labels, the no-live-test limit, the recorded timestamps/numbers, file paths and commands. The script review protected meaning and evidence scope, not decorative wording.

## 2. Invisible-mark hygiene

`layer_a.py inspect` found zero suspicious characters in the script, narration, transcript and README. No cleaning was needed, so protected spans were unchanged.

## 3. Surface pass

The first draft had five scanner candidates: two em dashes in metadata, one `not_X_but_Y` construction in the local label note, and two curly apostrophes. The final version uses plain colons and straight punctuation. The local note now reads “No customer email is sent” instead of the contrast construction.

The independent script read then found three Medium audience-language issues, all resolved before recording:

- “staging check” became “separate online test”;
- “disposable test mailbox” became “throwaway test inbox”;
- test jargon on the limit card became “Resending was checked locally and in the separate online test; unclear-outcome safety was tested locally only.”

Final narration scan: one weak `repeated_openings` candidate on the closing cadence, “One request. One job. One approved reply.” Kept: the repetition is the deliberate spoken ending and carries the three outcomes. The final script note scan has no strong candidates.

The new page prose scan produced only weak candidates: intentional repeated headings/cadence, two factual three-part lists, and short link descriptions. Kept because they name real sequence steps or evidence contents, not decorative filler.

## 4. Discourse audit

Mode matrix used: business, with technical dimensions only where the narration explains a product state.

| Dimension | Observation | Disposition |
| --- | --- | --- |
| EVT (causal chain) | Form → reference → one job → staff approval → local record → closed job. The unclear-outcome limit is stated rather than hidden. | Keep. The sequence is the product behaviour being demonstrated. |
| PLT (unity/agency) | One thread: one customer request stays one job and one approved reply. Repeat business is the only branch. | Keep. No subplot or invented complication. |
| STR (structure) | Problem, outcome, customer, team, record, repeat, separate online test, limit, close. | Keep. The limit is placed before the closing claim so it qualifies the story. |
| REV (reveal) | No dramatic reveal; the reference receipt and approved reply are shown plainly. | Not applicable beyond ordinary explanation. |
| PER (perspective) | Second person is avoided; “the customer”, “the team” and “a member of staff” carry the actions. The viewer is addressed only as “Here” in the recording. | Keep. No product-as-hero language. |
| SIT (message explicitness) | Local, online and unverified limits are named in captions and on-screen cards. | Keep. The explicitness is required for a truthful product walkthrough. |
| SET / TMP / SOC | No sensory scene-setting, flashback or social network. | Skip. Fiction-only or irrelevant to a short product walkthrough. |

No facts, names, dialogue, quirks or uncertainty were invented to imitate a style.

## 5. Verification report

### Verifiable

- `fact_diff.py` between the pre-review narration and final narration: `ok: true`, with no dropped, added or changed number, number word, proper name, quote, URL or citation.
- `protected_spans.py check`: `ok`.
- Final narration word count: 207, inside the 150–225 target. Final script review: PASS.
- `layer_a.py inspect`: zero suspicious invisible/format characters in the new prose.
- Claims were checked against `docs/evidence/v2/walkthrough-run.json`, `docs/evidence/v2/tier-b-evidence.md`, `docs/evidence/v2/staging-receipt-headers.txt`, `README.md` and the v2 tests. The walkthrough QA record maps the claims.
- The separate online test is described as one made-up message through Gmail to a throwaway test inbox over a temporary secure web address, with no real customer, paid provider or permanent public website.
- No live test of an unclear reply outcome is claimed. Resending was checked locally and in the separate online test; the unclear-outcome safety was tested locally only.

### Best effort

- Short sentences and concrete nouns were chosen for first-listening comprehension.
- The closing triad uses repetition as cadence; some parallel three-part phrasing remains in page metadata where it names real steps or file contents.
- Residual scanner candidates are listed above with reasons rather than suppressed.

### Not established

- No human listening, comprehension test, audience response or editorial cold-read was performed. The independent AI script read is a language and claims check, not audience evidence.
- This pass makes no claim about detector evasion, classifier labels or human authorship.
