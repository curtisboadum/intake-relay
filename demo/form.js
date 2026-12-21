const el = (id) => document.getElementById(id);
let lastRequest = null,
  currentId = null,
  token = null,
  currentStatus = '',
  busy = false;
const form = el('enquiry');
async function post(endpoint, data) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch('/api/' + endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Demo': '1' },
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    if (endpoint === 'enquiries' && res.status === 409 && (await res.json()).error === 'IDENTITY_CONFLICT')
      throw new Error('IDENTITY_CONFLICT');
    if (!res.ok) throw new Error('Request failed');
    return await res.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

function controls() {
  el('submit').disabled = busy || Boolean(token);
  el('repeat').hidden = !lastRequest;
  el('repeat').disabled = busy;

  for (const id of ['approve', 'reject']) {
    el(id).hidden = !(token && currentStatus === 'AWAITING_APPROVAL');
    el(id).disabled = busy;
  }
}

async function refresh(duplicate) {
  for (let i = 0; i < 35; i++) {
    const record = await post('status', { intake_id: currentId });
    currentStatus = record.status;
    render(record, duplicate);
    const waiting =
      currentStatus === 'DELIVERY_QUEUED' ||
      currentStatus === 'APPROVED' ||
      (currentStatus === 'DELIVERED_TEST' && !record.crm_status);
    if (!waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Refresh limit reached');
}

function render(record, duplicate) {
  el('pending').hidden = true;
  el('result').hidden = false;
  el('result').replaceChildren();

  const statusText = (duplicate ? 'Duplicate blocked · ' : '') + record.status.replaceAll('_', ' ');
  el('status').textContent = statusText;

  const dl = document.createElement('dl');
  el('result').appendChild(dl);

  function row(title, value) {
    if (value === null || value === undefined || value === '') return;

    const dt = document.createElement('dt');
    dt.textContent = title;

    const dd = document.createElement('dd');
    dd.textContent = String(value).replaceAll('_', ' ');

    dl.appendChild(dt);
    dl.appendChild(dd);
  }

  row('Request', record.intent?.deterministic);
  row(
    'Extraction',
    record.model_mode === 'ollama'
      ? 'Local Qwen3'
      : record.model_mode === 'fallback'
        ? 'Rules after fallback'
        : record.model_mode,
  );
  if (record.score) {
    row('Score', record.score.score + ' / 100 · ' + record.score.label);
  }
  row(
    'Factors',
    Object.entries(record.score?.breakdown?.factors || {})
      .filter(([, v]) => v > 0)
      .map(([k, v]) => k + ' ' + v)
      .join(' · '),
  );
  row('Queue', record.owner);
  if (Number.isFinite(record.pipeline_ms)) {
    row('Time to draft', record.pipeline_ms.toLocaleString('en-GB') + ' ms');
  }
  if (Number.isFinite(record.approval_wait_ms)) {
    row('Approval wait', record.approval_wait_ms.toLocaleString('en-GB') + ' ms');
  }
  if (Number.isFinite(record.total_ms)) {
    row('First response', record.total_ms.toLocaleString('en-GB') + ' ms');
  }
  row('Duplicates', record.duplicates);
  row('CRM', record.crm_status === 'DRY_RUN' ? 'Dry run' : record.crm_status);

  if (record.draft) {
    const blockquote = document.createElement('blockquote');
    blockquote.textContent = record.draft;
    el('result').appendChild(blockquote);
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  controls();
  const error = el('error'),
    status = el('status');
  error.textContent = '';
  status.textContent = 'Checking the enquiry…';
  try {
    await action();
  } catch (e) {
    if (e instanceof Error && e.message === 'IDENTITY_CONFLICT') {
      error.textContent = 'That email and phone do not match. Check both before sending again.';
      status.textContent = 'Contact details need review';
      el('result').hidden = true;
      return;
    }
    error.textContent = 'We could not confirm the test result. Check the local workflow before trying again.';
    status.textContent = 'Result unconfirmed';
  } finally {
    busy = false;
    controls();
  }
}

async function submit(request) {
  const result = await post('enquiries', request);
  if (!result.intake_id) throw Error();
  lastRequest = request;
  if (currentId !== result.intake_id) token = null;
  currentId = result.intake_id;
  if (result.approval_token) token = result.approval_token;
  currentStatus = result.status;
  await refresh(result.duplicate);
}

function decide(decision) {
  return run(async () => {
    if (!currentId || !token) return;
    await post('decision', { intake_id: currentId, token, decision });
    token = null;
    await refresh(false);
  });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy || token) return;
  const payload = Object.fromEntries(new FormData(form));
  for (const k of Object.keys(payload)) payload[k] = payload[k].trim();
  payload.consent = el('consent').checked;
  if ((!payload.email && !payload.phone) || !payload.consent) {
    el('error').textContent = 'Enter an email address or phone number and tick the consent box.';
    return;
  }
  run(() => submit({ request_id: crypto.randomUUID(), payload }));
});
el('repeat').addEventListener('click', () => {
  if (lastRequest) run(() => submit(lastRequest));
});
el('approve').addEventListener('click', () => decide('approved'));
el('reject').addEventListener('click', () => decide('rejected'));
controls();
