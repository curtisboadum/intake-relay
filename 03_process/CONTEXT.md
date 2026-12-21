# 03_process

**Inputs:** validated enquiries and bounded local-model output.
**Process:** extract, classify, score, route and request human approval. IR-04 segment A implements rules-first extraction, the exact intent labels and the bounded local `qwen3:4b` path; scoring, routing and approval remain later.
**Outputs:** structured extraction and classification, deterministic score breakdown, routing task and approval record.
**Check:** model-output schema validation and guarded state transitions.
