# Clean-clone review

21 December 2026 · Independent read-only OpenCode review of `859db44`. These notes summarise the original review. The [decisions and rechecks](dispositions.md) cover the subsequent changes.

The reviewer ran `make verify` on a clean clone. All 287 tests passed at that revision. The contract and n8n exports matched, all three mutations were caught and 16 signed loopback CRM checks passed. The tree remained clean. The [command log](clean-clone.txt) contains the output tails.

The review cross-checked links, fixtures, recorded timings, benchmark percentiles and the model's 14 matches in 18 eligible cases. The original recording was checked by metadata only. The revised film, local n8n and Ollama runs, browser replay and published CI need separate checks.

| Finding | Severity | Location at review | Observation |
|---|---|---|---|
| QA-01 | Low | Repository root | Readers lacked a map from the twelve requirements to tests and results. |
| QA-02 | Low | `docs/limits.md` and `EVIDENCE.md` | Readers could confuse the five-minute response target with a measured guarantee. |
| QA-03 | Low | `scripts/verify.sh` 4 | A macOS developer tools path was set on Linux too. |
| QA-04 | Low | `.github/workflows/ci.yml` | Major version tags left the exact Actions revisions unspecified. |
