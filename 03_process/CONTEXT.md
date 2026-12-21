# 03_process

**Inputs:** validated enquiries and bounded local-model output.
**Process:** extract, classify, score, route and request human approval. IR-01 fixes the extraction schema and transition guards; runtime processing arrives in IR-04.
**Outputs:** structured extraction, deterministic score breakdown, routing task and approval record.
**Check:** model-output schema validation and guarded state transitions.
