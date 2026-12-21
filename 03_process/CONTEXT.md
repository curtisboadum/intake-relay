# 03_process

**Inputs:** validated enquiries and bounded local-model output.
**Process:** extract, classify, score, route and request human approval. IR-04 segment A implements rules-first extraction, the exact intent labels and the bounded local `qwen3:4b` path. IR-04 now wires the pipeline: rules are the default extractor, the async model path runs outside the transaction on an immutable validated copy, scoring uses only the validated lead plus rule-inferred service/urgency, routing writes one task and one staff notification, and a deterministic template draft is persisted before any approval. Spam is blocked before drafting or sending.
**Outputs:** structured extraction and classification, deterministic score breakdown, routing task plus staff notification, and a persisted draft or approval record.
**Check:** model-output schema validation, deterministic decisions for score/gate/routing, and guarded state transitions.
