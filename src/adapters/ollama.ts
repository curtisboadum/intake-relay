// IR-04 local Ollama adapter. Fixed loopback endpoint, POST only, no tools,
// no redirects and no raw upstream body exposure.
export const OLLAMA_URL = 'http://127.0.0.1:11434/api/chat';
export const OLLAMA_MODEL = 'qwen3:4b';

export interface OllamaMessage {
  role: 'system' | 'user';
  content: string;
}

export interface OllamaRequest {
  url: string;
  model: string;
  body: {
    model: string;
    messages: OllamaMessage[];
    think: false;
    stream: false;
    format: Record<string, unknown>;
    options?: Record<string, unknown>;
  };
  timeoutMs: number;
}

export interface OllamaResponse {
  ok: boolean;
  status: number;
  content?: string;
  model?: string;
  digest?: string;
}

export type OllamaTransport = (request: OllamaRequest, signal: AbortSignal) => Promise<OllamaResponse>;

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function createOllamaTransport(fetchImpl: typeof fetch = fetch): OllamaTransport {
  return async (request, signal) => {
    if (request.url !== OLLAMA_URL) throw new Error('IR-04: only the fixed loopback endpoint is allowed');
    const response = await fetchImpl(OLLAMA_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request.body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) return { ok: false, status: response.status };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, status: response.status };
    }
    if (!isRecord(body)) return { ok: false, status: response.status };
    const message = isRecord(body.message) ? body.message : {};
    return {
      ok: true,
      status: response.status,
      content: typeof message.content === 'string' ? message.content : undefined,
      model: typeof body.model === 'string' ? body.model.slice(0, 80) : undefined,
      digest: typeof body.digest === 'string' ? body.digest.slice(0, 128) : undefined,
    };
  };
}
