# Extract and classify (IR-04 segment A)

**Inputs:** a validated lead payload (`source`, `service_type`, `message`, optional `urgency` and contact fields), an optional injected model transport, or an opt-in local Ollama instance.
**Outputs:** `ExtractEnquiryResult` from `src/extract.ts`.

## Result shape

- `extraction`: exactly `service_type`, `urgency`, `location` (string or `null`), `summary`, `confidence` (0..1), `model_mode` (`rules`, `ollama` or `fallback`). This object alone must pass `validateModelOutput`.
- `classification`: one of `NEW_ENQUIRY`, `QUOTE_REQUEST`, `SUPPORT`, `INVOICE_QUERY`, `PARTNER`, `SPAM`, `OTHER`. It is separate from `extraction`.
- Diagnostics: `source`, `model_mode`, `attempts`, `fallback_reason`, `latency_ms`, `dry_run`, `model`, `model_digest`.

## Deterministic rules

`src/adapters/rule_extractor.ts` is the offline baseline. It preserves an explicit service type or infers one from service hints, keeps a bounded urgency, extracts a UK town/postcode (or postcode alone) into `location`, redacts contact details from the summary, derives a bounded confidence and records the payload source as provenance. Intent classification is keyword/order based and deterministic.

## Local model path

`src/adapters/ollama.ts` posts to the fixed loopback endpoint `http://127.0.0.1:11434/api/chat` with model `qwen3:4b`, `think: false`, `stream: false`, `temperature: 0`, no tools, no redirects and a strict JSON output schema (`additionalProperties: false`). Each attempt has an independent timeout (default 60 s for a cold model), and at most two attempts run. The prompt contains only redacted enquiry fields: no contact fields, environment values or local paths. Untrusted text is labelled `UNTRUSTED ENQUIRY DATA` and treated as data.

Model output is accepted only when it has exactly the allowed keys, correct types, a confidence at or above `minConfidence`, an exact classification label and passes the contract validator. Parse, schema, timeout, transport, HTTP and low-confidence failures all fall back to rules extraction with `model_mode: "fallback"`, `confidence: 0` and a neutral summary. The model never controls score, routing, approval, permissions or delivery.

## Access control

Real access requires `allowRealModel: true` and a non-CI process. `process.env.CI` cannot be cleared by `options.env`. Tests inject a fake transport and make no network calls. `make smoke-ollama` is the explicit opt-in check: it uses the real quote fixture, requires a validated real-model extraction, prints model, digest when available, `validated: true` and latency, and exits non-zero instead of reporting a fallback as success.

## Interface for the next worker

```ts
extractEnquiry(payload, options?): Promise<ExtractEnquiryResult>
extractWithRules(payload): RulesResult
classifyEnquiry(payload): Classification
canUseRealModel(options?): boolean
CLASSIFICATIONS
```

`ExtractOptions` accepts `transport`, `timeoutMs`, `minConfidence`, `mode` (`auto` | `rules` | `ollama`), `dryRun`, `allowRealModel` and `env`. `OllamaTransport` is `(request, signal) => Promise<OllamaResponse>`; the request body is fixed by `buildRequest` and the response carries only bounded `content`, `model` and `digest`.

## Tests and evidence

- `tests/extractors.test.ts`: nine behavioural tests covering intent labels, rules/provenance, structured success, malformed and low-confidence output, hung-transport timeout, prompt injection, gated modes and failure-body non-disclosure.
- `tests/extractors-fixture.test.ts`: the synthetic Ollama-authored email intent table.
- Red/green transcripts live in `docs/evidence/ir04-extract-*.txt` with local paths redacted.
