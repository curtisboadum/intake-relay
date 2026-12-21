// Opt-in smoke test against the real local qwen3:4b. Never a fallback success.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateModelOutput } from '../src/contract.ts';
import { extractEnquiry } from '../src/extract.ts';
import { OLLAMA_MODEL } from '../src/adapters/ollama.ts';

async function main(): Promise<void> {
  if (process.env.ALLOW_REAL_MODEL !== '1') {
    console.error('smoke-ollama: opt-in required; run make smoke-ollama');
    process.exitCode = 2;
    return;
  }
  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), 'fixtures/valid/website-water-heater-quote.json'), 'utf8'),
  );
  const started = Date.now();
  const result = await extractEnquiry(fixture.payload, {
    mode: 'ollama',
    allowRealModel: true,
    minConfidence: 0.5,
    timeoutMs: 60_000,
  });
  if (result.extraction.model_mode !== 'ollama' || result.fallback_reason !== null) {
    console.error(`smoke-ollama: no real model success (${result.fallback_reason ?? 'fallback'})`);
    process.exitCode = 1;
    return;
  }
  const check = validateModelOutput(JSON.stringify(result.extraction));
  if (!check.ok) {
    console.error('smoke-ollama: extraction failed contract validation');
    process.exitCode = 1;
    return;
  }
  console.log(`model: ${result.model ?? OLLAMA_MODEL}`);
  console.log(`digest: ${result.model_digest ?? 'unavailable'}`);
  console.log('validated: true');
  console.log(`latency_ms: ${result.latency_ms || Date.now() - started}`);
}

void main().catch(() => {
  console.error('smoke-ollama: real model request failed');
  process.exitCode = 1;
});
