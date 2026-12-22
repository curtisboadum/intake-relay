import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const FORM_SRC = readFileSync(new URL('../site/form.js', import.meta.url), 'utf8');
const SERVICES = ['boiler_repair', 'bathroom_install'];

type Input = {
  name: string;
  email: string;
  phone: string;
  service_type: string;
  urgency: string;
  message: string;
  consent: boolean;
};

function validInput(): Input {
  return {
    name: 'Jordan Miles',
    email: 'jordan.miles@example.test',
    phone: '+44 7700 900101',
    service_type: 'boiler_repair',
    urgency: 'normal',
    message: 'The boiler has stopped heating water.',
    consent: true,
  };
}

function validPayload() {
  return { ...validInput(), phone: '+44 7700 900101' };
}

function loadForm(): any {
  const sandbox: Record<string, any> = { console };
  runInNewContext(FORM_SRC, sandbox, { filename: 'site/form.js' });
  return sandbox.CustomerEnquiry;
}

function harness(overrides: { sendImpl?: (id: string, payload: any) => Promise<{ status: number }> } = {}) {
  const api = loadForm();
  const calls = {
    ids: [] as string[],
    payloads: [] as any[],
    errors: [] as Record<string, string>[],
    statuses: [] as { kind: string; message: string }[],
    receipts: [] as string[],
    cleared: 0,
    busy: [] as boolean[],
  };
  let input = validInput();
  let n = 0;
  const send = async (id: string, payload: any) => {
    calls.ids.push(id);
    calls.payloads.push(payload);
    if (overrides.sendImpl) return overrides.sendImpl(id, payload);
    return { status: 202 };
  };
  const controller = api.createEnquiryController({
    readInput: () => input,
    services: SERVICES,
    crypto: {
      randomUUID: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    },
    send,
    view: {
      showErrors: (errors: Record<string, string>) => calls.errors.push(errors),
      setBusy: (busy: boolean) => calls.busy.push(busy),
      showStatus: (kind: string, message: string) => calls.statuses.push({ kind, message }),
      showReceipt: (id: string) => calls.receipts.push(id),
      clearPersonal: () => {
        calls.cleared += 1;
      },
    },
  });
  return {
    api,
    controller,
    calls,
    setInput: (next: Input) => {
      input = next;
    },
  };
}

test('validate builds the exact contract payload and rejects invalid details', () => {
  const api = loadForm();
  const good = api.validate(validInput(), SERVICES);
  assert.equal(good.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(good.payload)), validPayload());

  const cases: [Partial<Input>, string][] = [
    [{ name: '   ' }, 'name'],
    [{ email: 'not-an-email' }, 'email'],
    [{ phone: '07700 900101' }, 'phone'],
    [{ service_type: 'unknown_service' }, 'service_type'],
    [{ urgency: 'low' }, 'urgency'],
    [{ message: 'x'.repeat(5001) }, 'message'],
    [{ consent: false }, 'consent'],
  ];
  for (const [change, field] of cases) {
    const result = api.validate({ ...validInput(), ...change }, SERVICES);
    assert.equal(result.ok, false, field);
    assert.ok(result.errors[field], field);
  }

  const blankPhone = api.validate({ ...validInput(), phone: '   ' }, SERVICES);
  assert.equal(blankPhone.payload.phone, '');
});

test('sendEnquiry posts only the contract body to the local enquiry route', async () => {
  const api = loadForm();
  const calls: { url: string; options: any }[] = [];
  const fetchImpl = async (url: string, options: any) => {
    calls.push({ url, options });
    return { status: 202 };
  };
  const requestId = '11111111-1111-4111-8111-111111111111';
  const payload = validPayload();
  const result = await api.sendEnquiry({ fetchImpl, requestId, payload });

  assert.equal(result.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/enquiry');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.credentials, 'same-origin');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, { requestId, payload });
  assert.equal('source' in body.payload, false);
});

test('response statuses are classified without exposing server details', () => {
  const api = loadForm();
  assert.equal(api.interpretResponse(202), 'received');
  assert.equal(api.interpretResponse(400), 'invalid');
  assert.equal(api.interpretResponse(409), 'conflict');
  assert.equal(api.interpretResponse(429), 'rate_limited');
  assert.equal(api.interpretResponse(503), 'unavailable');
  assert.equal(api.interpretResponse(500), 'unavailable');
  assert.equal(api.interpretResponse(200), 'unavailable');
});

test('invalid details are reported per field before anything is sent', async () => {
  const h = harness();
  h.setInput({ ...validInput(), email: 'nope' });
  const result = await h.controller.submit();

  assert.equal(result.kind, 'invalid');
  assert.equal(h.calls.ids.length, 0);
  assert.ok(h.calls.errors.at(-1)?.email);
});

test('unchanged retries keep the request id and changed details get a fresh one', async () => {
  const statuses = [503, 503, 202];
  const h = harness({ sendImpl: async () => ({ status: statuses.shift() ?? 202 }) });

  await h.controller.submit();
  await h.controller.submit();
  assert.equal(h.calls.ids.length, 2);
  assert.equal(h.calls.ids[0], h.calls.ids[1]);

  h.setInput({ ...validInput(), urgency: 'high' });
  await h.controller.submit();
  assert.equal(h.calls.ids.length, 3);
  assert.notEqual(h.calls.ids[2], h.calls.ids[1]);
  assert.equal(h.calls.payloads[2].urgency, 'high');
});

test('network failures keep the details and never show a receipt', async () => {
  const h = harness({
    sendImpl: async () => {
      throw new Error('offline');
    },
  });
  const result = await h.controller.submit();

  assert.equal(result.kind, 'network');
  assert.equal(h.calls.cleared, 0);
  assert.equal(h.calls.receipts.length, 0);
  assert.equal(h.calls.statuses.at(-1)?.kind, 'error');
});

test('a 202 clears personal values, shows the receipt and resets the request id', async () => {
  const h = harness();
  const first = await h.controller.submit();

  assert.equal(first.kind, 'received');
  assert.equal(h.calls.cleared, 1);
  assert.deepEqual(h.calls.receipts, [first.requestId]);
  assert.equal(h.calls.statuses.at(-1)?.kind, 'success');

  await h.controller.submit();
  assert.notEqual(h.calls.ids[1], h.calls.ids[0]);
});

test('a second submit while the first is in flight is ignored', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const h = harness({
    sendImpl: async () => {
      if (first) {
        first = false;
        await gate;
      }
      return { status: 202 };
    },
  });

  const pending = h.controller.submit();
  try {
    const second = await h.controller.submit();
    assert.equal(second.kind, 'busy');
    assert.equal(h.calls.ids.length, 1);
  } finally {
    release();
    await pending;
  }
});

test('the customer UI uses text nodes and keeps markup free of inline code', () => {
  assert.doesNotMatch(FORM_SRC, /\.innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

  const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(FORM_SRC, /localStorage|sessionStorage|document\.cookie|https?:\/\//);

  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  assert.ok(scripts.length > 0);
  for (const tag of scripts) assert.match(tag, /\ssrc=/);
});
