import { validateEnquiry } from '/assets/validation.js';

const form = document.querySelector('#enquiry-form');
if (form instanceof HTMLFormElement) {
  const storageKey = 'intake-relay-v2.pending';
  const status = document.querySelector('#form-status');
  const submit = document.querySelector('#submit-button');
  const fields = ['name', 'email', 'phone', 'serviceType', 'message', 'contactPreference', 'appointmentPreference'];

  function newRequestId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return `req-${globalThis.crypto.randomUUID()}`;
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return 'req-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function readPending() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      if (parsed && typeof parsed.requestId === 'string' && parsed.values && typeof parsed.values === 'object') return parsed;
    } catch { /* storage may be unavailable */ }
    return { requestId: newRequestId(), values: {} };
  }

  function writePending(requestId, values) {
    try { sessionStorage.setItem(storageKey, JSON.stringify({ requestId, values })); } catch { /* retry id still lives in memory */ }
  }

  function clearPending() {
    try { sessionStorage.removeItem(storageKey); } catch { /* nothing to clear */ }
  }

  let pending = readPending();
  for (const field of fields) {
    const input = form.elements.namedItem(field);
    if (!input) continue;
    const value = pending.values[field];
    if (typeof value !== 'string') continue;
    if (input instanceof RadioNodeList) input.value = value;
    else if ('value' in input) input.value = value;
  }

  function collect() {
    const data = new FormData(form);
    const values = {};
    for (const field of fields) values[field] = String(data.get(field) ?? '');
    return values;
  }

  function setErrors(errors = {}) {
    for (const note of form.querySelectorAll('[data-error-for]')) {
      const key = note.getAttribute('data-error-for');
      const input = form.elements.namedItem(key);
      const message = errors[key] || '';
      note.textContent = message;
      note.hidden = !message;
      if (input) {
        if (input instanceof RadioNodeList) {
          for (const node of input) node.setAttribute('aria-invalid', message ? 'true' : 'false');
        } else if (typeof input.setAttribute === 'function') {
          if (message) input.setAttribute('aria-invalid', 'true');
          else input.removeAttribute('aria-invalid');
        }
      }
    }
  }

  function showStatus(message, options = {}) {
    if (!(status instanceof HTMLElement)) return;
    status.replaceChildren();
    const heading = document.createElement('h2');
    heading.textContent = options.heading || 'Check your enquiry';
    const copy = document.createElement('p');
    copy.textContent = message;
    status.append(heading, copy);
    if (options.reference) {
      const ref = document.createElement('p');
      const code = document.createElement('code');
      code.textContent = options.reference;
      ref.append('Your reference: ', code);
      status.append(ref);
    }
    if (options.link) {
      const link = document.createElement('p');
      const anchor = document.createElement('a');
      anchor.href = '/';
      anchor.textContent = 'Send another enquiry';
      link.append(anchor);
      status.append(link);
    }
    status.classList.toggle('error', options.error === true);
    status.hidden = false;
    status.setAttribute('role', options.error ? 'alert' : 'status');
  }

  function focusFirstError(errors) {
    const first = fields.find((field) => errors[field]);
    if (!first) return;
    const input = form.elements.namedItem(first);
    if (input instanceof RadioNodeList) input[0]?.focus();
    else if (input && typeof input.focus === 'function') input.focus();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = collect();
    const services = Array.from(form.querySelectorAll('#serviceType option')).map((option) => option.value);
    const result = validateEnquiry(values, {
      services,
      capture: form.dataset.capture === 'true',
    });
    if (result.errors) {
      setErrors(result.errors);
      showStatus('Some fields need attention. Nothing has been sent.', { error: true });
      focusFirstError(result.errors);
      return;
    }

    setErrors({});
    if (status instanceof HTMLElement) status.hidden = true;
    if (submit instanceof HTMLButtonElement) submit.disabled = true;
    writePending(pending.requestId, values);
    try {
      const response = await fetch('/api/enquiries', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ...values, requestId: pending.requestId }),
      });
      let body = {};
      try { body = await response.json(); } catch { /* handled below */ }

      if (response.status === 200 || response.status === 201) {
        clearPending();
        form.hidden = true;
        showStatus('We received your enquiry and saved it for staff review. Keep the reference below if you need to contact us.', {
          heading: 'Enquiry received',
          reference: typeof body.requestId === 'string' ? body.requestId : pending.requestId,
          link: true,
        });
        return;
      }
      if (response.status === 400 && body.fields && typeof body.fields === 'object') {
        setErrors(body.fields);
        showStatus('Some fields need attention. Your details have not been sent.', { error: true });
        focusFirstError(body.fields);
        return;
      }
      if (response.status === 409) {
        // A changed request under an old reference is terminal. Start a fresh
        // reference before the customer edits and sends again.
        const message = body.message || 'This request reference was already used for different details. Check your details and send again with a new reference.';
        pending = { requestId: newRequestId(), values };
        clearPending();
        setErrors({ form: message });
        showStatus(message, { heading: 'Start a new request', error: true });
        return;
      }
      if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        showStatus(`Too many attempts. Wait ${retry ? `${retry} seconds` : 'a few minutes'} and try again. Your details and reference are still here.`, { error: true });
        return;
      }
      showStatus('The service is temporarily unavailable. Your details and reference are still here. Try again shortly.', { error: true });
    } catch {
      showStatus('The connection failed. Your details and reference are still here. Check your connection and try again.', { error: true });
    } finally {
      if (submit instanceof HTMLButtonElement) submit.disabled = false;
    }
  });
}
