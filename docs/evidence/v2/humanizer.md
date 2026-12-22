# Humanizer pass: public v2 README and pilot guides

Date: 22 December 2026
Scope: `README.md`, `docs/pilot.md`, `docs/v2-security.md`, `docs/v2-operations.md`.

## Brief

Mode: technical and business mixed, technical dominant. Ownership: project-authored. Audience: a reviewer or operator deciding whether the v2 evidence is credible. Protected spans: commands, file paths, URLs, version numbers, measured values, product and status names. The rewrite does not ask for detector evasion or human authorship.

## Surface and discourse changes

- Replaced the v1 opening story’s implied present-tense product scope with the v2 candidate’s actual boundary.
- Put the problem, workflow, measured local result, run command and limits on the first screen.
- Removed generic product adjectives that were not supported by evidence.
- Kept the single-run numbers next to their dates, machine and measurement boundary.
- Separated real, local-capture, blocked and unverified capabilities.
- Used direct verbs for operator actions and avoided borrowing certainty from tests for deployment claims.
- Left technical uses of “key” and the typographic apostrophe in “author’s”; both are deliberate English, not filler.

## Verification report

### Verifiable

- Claims and numbers were compared with `docs/evidence/v2/operator-journey.json`, `load-smoke.json`, `browser.txt`, and the unit/integration commands.
- Commands and paths were checked by `scripts/repository_check.mjs` for broken local links and missing files.
- The surface scanner found two weak candidates: technical “key” on the backup-limit line and a curly apostrophe in a licence sentence. Neither changes a factual claim.
- No detector-evasion, watermark-removal or human-authorship claim is made.

### Best effort

- Short sentences, concrete verbs and outcome-first ordering were edited by hand. A reader can still find product-document patterns because the text is deliberately a technical README.
- The measured local timings are not presented as typical, human or hosted performance.

### Not established

- No reader comprehension test, human cold-read, external editorial review or audience response was performed.
- This pass cannot establish whether any detector or classifier would label the prose as machine-written, and it makes no claim about that.
