# 03_process

## Inputs

Validated enquiries and bounded local-model output.

## Process

Extract, classify, score, route and request human approval. Rules extraction is the default. The optional local `qwen3:4b` path runs outside the SQLite transaction on an immutable validated copy. Scoring uses only the validated lead plus rule-inferred service and urgency. Routing writes one task and one staff notification. A deterministic template draft is persisted before any approval. Spam is blocked before drafting or delivery.

The model is advisory. It cannot set score, approval, routing or permissions, and its reported classification never defines a quote. Approval tokens are hashed at rest, bound to the intake and expiry, and consumed once.

## Outputs

Structured extraction and classification, a deterministic score breakdown, a routing task, a staff notification, and a persisted draft or approval record.

## Check

```bash
node --test tests/extraction.test.ts tests/extractors.test.ts tests/paraphrases.test.ts tests/score.test.ts tests/pipeline.test.ts tests/pipeline-guard.test.ts tests/approval.test.ts tests/approval_adversarial.test.ts tests/injection.test.ts
```

Decisions must be deterministic for the same input. Guarded state transitions are covered by the adversarial tests. Detail is in `extract_classify.md`, `score_route.md`, `approval.md` and `docs/security.md`.
