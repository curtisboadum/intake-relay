// Business desk. A text-only workspace over the relay's SQLite state, n8n
// executions and captured loopback mail. The pure view/state helpers are
// exported so they can be checked in Node without a browser.

const MAX_MESSAGE = 5000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+[1-9][0-9]{6,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const URGENCIES = ['normal', 'high'];
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MODE_LABELS = { ollama: 'Ollama', rules: 'Rules', fallback: 'Rules after fallback' };

const STATUS_VIEWS = {
  SMTP_ACCEPTED: { label: 'Accepted by the test mail server', tone: 'ok', waiting: true },
  DELIVERY_QUEUED: { label: 'Delivery queued', tone: 'progress', waiting: true },
  AWAITING_APPROVAL: { label: 'Awaiting approval', tone: 'review', waiting: false },
  DEAD_LETTER: { label: 'Dead letter', tone: 'danger', waiting: false },
  DELIVERY_UNKNOWN: { label: 'Delivery unknown', tone: 'warn', waiting: true },
  RETRY_WAIT: { label: 'Retry wait', tone: 'warn', waiting: true },
  BLOCKED: { label: 'Blocked', tone: 'danger', waiting: false },
};

const text = (value) => (typeof value === 'string' ? value : '');

export function humanise(value) {
  const raw = text(value).trim();
  if (!raw) return 'Unknown';
  const words = raw.replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function statusView(status) {
  const code = text(status);
  const known = STATUS_VIEWS[code];
  if (known) return { code, ...known };
  return { code, label: humanise(code), tone: 'neutral', waiting: false };
}

const SHORT_STATUS = { SMTP_ACCEPTED: 'Mail accepted' };

export function statusPill(status) {
  const view = statusView(status);
  return SHORT_STATUS[view.code] ?? view.label;
}

export function emptyDesk() {
  return { business: { name: '', services: {} }, jobs: [], inbox: [], duplicates: 0 };
}

function sortJobs(jobs) {
  return jobs
    .map((job, index) => ({ job, index, time: Date.parse(job.created_at) }))
    .sort((left, right) => {
      const leftTime = Number.isFinite(left.time);
      const rightTime = Number.isFinite(right.time);
      if (leftTime && rightTime && left.time !== right.time) return right.time - left.time;
      return left.index - right.index;
    })
    .map((entry) => entry.job);
}

export function normaliseDesk(raw) {
  const desk = emptyDesk();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return desk;

  const business = raw.business && typeof raw.business === 'object' ? raw.business : {};
  desk.business.name = text(business.name).trim();

  const services =
    business.services && typeof business.services === 'object' && !Array.isArray(business.services)
      ? business.services
      : {};
  for (const [key, value] of Object.entries(services)) {
    if (!key || UNSAFE_KEYS.has(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const label = text(value.label).trim();
    desk.business.services[key] = {
      label: label || key,
      queue: text(value.queue).trim(),
      review: value.review === true,
    };
  }

  for (const entry of Array.isArray(raw.jobs) ? raw.jobs : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const intakeId = text(entry.intake_id).trim();
    if (!intakeId) continue;
    desk.jobs.push({
      intake_id: intakeId,
      service_type: text(entry.service_type),
      queue: text(entry.queue),
      status: text(entry.status),
      score: Number.isFinite(entry.score) ? entry.score : 0,
      classification: text(entry.classification),
      advisory: typeof entry.advisory === 'string' ? entry.advisory : null,
      model: typeof entry.model === 'string' ? entry.model : null,
      model_mode: text(entry.model_mode),
      created_at: text(entry.created_at),
      name: text(entry.name),
      message: text(entry.message),
      draft: text(entry.draft),
      execution_id: typeof entry.execution_id === 'string' ? entry.execution_id : null,
    });
  }
  desk.jobs = sortJobs(desk.jobs);

  for (const entry of Array.isArray(raw.inbox) ? raw.inbox : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const mail = {
      from: text(entry.from),
      to: text(entry.to),
      subject: text(entry.subject),
      body: text(entry.body),
      messageId: text(entry.messageId),
    };
    if (Object.values(mail).some((value) => value !== '')) desk.inbox.push(mail);
  }

  const duplicates = Number(raw.duplicates);
  desk.duplicates = Number.isFinite(duplicates) && duplicates > 0 ? Math.trunc(duplicates) : 0;
  return desk;
}

export function serviceEntries(business) {
  const services = business?.services;
  if (!services || typeof services !== 'object') return [];
  return Object.entries(services)
    .filter(([key, value]) => key && !UNSAFE_KEYS.has(key) && value && typeof value === 'object')
    .map(([key, value]) => ({
      key,
      label: text(value.label) || key,
      queue: text(value.queue),
      review: value.review === true,
    }));
}

export function latestJob(desk) {
  return Array.isArray(desk?.jobs) && desk.jobs.length > 0 ? desk.jobs[0] : null;
}

export function resolveSelectedJob(desk, selectedId) {
  const jobs = Array.isArray(desk?.jobs) ? desk.jobs : [];
  return jobs.find((job) => job.intake_id === selectedId) ?? latestJob(desk);
}

export function modelView(job) {
  if (!job) return null;
  const modeCode = text(job.model_mode);
  const mode = MODE_LABELS[modeCode] ?? (modeCode ? humanise(modeCode) : 'Unknown mode');
  const model =
    job.model ||
    (modeCode === 'ollama'
      ? 'Local model'
      : modeCode === 'fallback'
        ? 'Rules after fallback'
        : 'Rules engine');
  const suggestion = job.advisory || 'No model suggestion';
  const decision = job.classification || 'Not classified';

  let note;
  if (modeCode === 'fallback') note = 'The local model was unavailable; rules decided.';
  else if (!job.advisory) note = 'Routing used the deterministic rules.';
  else if (job.advisory === job.classification) note = 'Suggestion agrees with the routing decision.';
  else note = 'The model suggested a different category. The routing rules made the decision.';

  return { model, mode, modeCode, suggestion, decision, note };
}

export function jobFacts(job, business) {
  if (!job) return [];
  const service =
    business?.services && Object.hasOwn(business.services, job.service_type)
      ? business.services[job.service_type]
      : null;
  const view = modelView(job);
  return [
    { label: 'Status', value: statusView(job.status).label },
    { label: 'Service queue', value: job.queue || service?.queue || 'Not assigned' },
    { label: 'Routing decision', value: job.classification || 'Not classified' },
    { label: 'Model suggestion', value: job.advisory || 'No model suggestion' },
    { label: 'Model', value: `${view.model} · ${view.mode}` },
    { label: 'Score', value: `${job.score} / 100` },
    { label: 'n8n execution', value: job.execution_id || 'Not linked' },
    { label: 'SQLite record', value: job.intake_id },
  ];
}

const PRICE_HINT = /(?:[£$€]\s?\d|\b(?:price|pricing|quote|quotation|cost|fee|charge|invoice)\b)/i;

export function priceHold(status, job = null) {
  if (status !== 'AWAITING_APPROVAL') return null;
  const detail = `${text(job?.draft)} ${text(job?.message)} ${text(job?.classification)}`;
  if (PRICE_HINT.test(detail)) {
    return 'This is a price enquiry. The team needs to review the acknowledgement before it can go out.';
  }
  return 'The team needs to check this reply first. This enquiry is on hold.';
}

export function shortId(intakeId) {
  const id = text(intakeId).trim();
  if (!id) return 'unknown';
  return id.length > 8 ? '…' + id.slice(-8) : id;
}

export function repeatNotice(receipt) {
  const id = shortId(receipt?.intake_id);
  if (receipt?.duplicate) {
    return `One repeat blocked · already on file as ${id}. No second job was created.`;
  }
  if (receipt?.status === 'BLOCKED') {
    const reason = humanise(receipt?.reason_code);
    return reason === 'Unknown'
      ? 'Blocked · the desk refused this enquiry. No job was created.'
      : `Blocked · ${reason}. No job was created.`;
  }
  return `New job · logged as ${id}.`;
}

export function normaliseReceipt(receipt) {
  const raw = receipt && typeof receipt === 'object' ? receipt : {};
  const cleaned = {
    intake_id: text(raw.intake_id),
    duplicate: raw.duplicate === true,
    status: text(raw.status),
    model_mode: typeof raw.model_mode === 'string' ? raw.model_mode : undefined,
  };
  const reason = text(raw.reason_code).trim();
  if (reason) cleaned.reason_code = reason;
  return cleaned;
}

export function validateEnquiry(fields, services) {
  const input = fields && typeof fields === 'object' ? fields : {};
  const errors = {};
  const name = text(input.name).trim();
  const company = text(input.company).trim();
  const email = text(input.email).trim();
  const phone = text(input.phone).trim();
  const serviceType = text(input.service_type).trim();
  const urgency = text(input.urgency).trim() || 'normal';
  const message = text(input.message).trim();

  if (!name) errors.name = 'Add the customer name.';
  if (!email && !phone) errors.contact = 'Add an email address or phone number.';
  else if (!email)
    errors.email = 'Add a .test email address; a phone number alone is not enough in this workspace.';
  else if (!EMAIL.test(email)) errors.email = 'Use a valid email address.';
  else if (!email.toLowerCase().endsWith('.test'))
    errors.email = 'Use a .test email address in this workspace.';
  if (phone && !PHONE.test(phone))
    errors.phone = 'Use an international phone number, for example +447700900101.';
  if (!serviceType || !services || !Object.hasOwn(services, serviceType))
    errors.service_type = 'Choose a service from the business profile.';
  if (!URGENCIES.includes(urgency)) errors.urgency = 'Choose normal or high urgency.';
  if (!message) errors.message = 'Add a short description of the problem.';
  else if (message.length > MAX_MESSAGE)
    errors.message = `Keep the message under ${MAX_MESSAGE} characters.`;
  if (input.consent !== true) errors.consent = 'Consent is required before sending.';

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: {},
    payload: {
      name,
      company,
      email,
      phone,
      source: 'website_form',
      service_type: serviceType,
      message,
      urgency,
      consent: true,
    },
  };
}

export function pruneFieldErrors(shown, fields, services) {
  const fresh = validateEnquiry(fields, services).errors;
  const kept = {};
  const previous = shown && typeof shown === 'object' ? shown : {};
  for (const key of Object.keys(previous)) {
    if (fresh[key]) kept[key] = fresh[key];
  }
  return kept;
}

export function editFeedback(shown, fields, services, receipt) {
  return {
    errors: pruneFieldErrors(shown, fields, services),
    clearNote: Boolean(receipt),
  };
}

export function enquiryBody(requestId, fields, services) {
  const id = text(requestId).trim();
  if (!UUID.test(id)) return { ok: false, errors: { request_id: 'Request id must be a UUID.' } };
  const validated = validateEnquiry(fields, services);
  if (!validated.ok) return { ok: false, errors: validated.errors };
  return { ok: true, body: { request_id: id, payload: validated.payload } };
}

export function shouldPoll(status, attempt, maxAttempts = 10) {
  return (
    statusView(status).waiting &&
    Number.isInteger(attempt) &&
    attempt >= 0 &&
    attempt < maxAttempts
  );
}

export function pollDelay(attempt, base = 1000, cap = 8000) {
  const step = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(cap, base * 2 ** step);
}

const API_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  'X-Relay-Demo': '1',
});

class DeskError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function initDesk(doc) {
  const byId = (id) => doc.getElementById(id);
  const nodes = {
    businessName: byId('business-name'),
    form: byId('enquiry-form'),
    name: byId('name'),
    company: byId('company'),
    email: byId('email'),
    phone: byId('phone'),
    serviceType: byId('service_type'),
    urgency: byId('urgency'),
    message: byId('message'),
    consent: byId('consent'),
    submit: byId('submit'),
    formNote: byId('form-note'),
    formError: byId('form-error'),
    tabs: doc.querySelector('.tabs'),
    tabJobs: byId('tab-jobs'),
    tabInbox: byId('tab-inbox'),
    panelJobs: byId('panel-jobs'),
    panelInbox: byId('panel-inbox'),
    jobsCount: byId('jobs-count'),
    inboxCount: byId('inbox-count'),
    current: byId('current-job'),
    recentHead: byId('recent-head'),
    recent: byId('recent-jobs'),
    latestButton: byId('latest-button'),
    inbox: byId('inbox-list'),
    deskError: byId('desk-error'),
    sqliteLine: byId('sqlite-line'),
    mailLine: byId('mail-line'),
    emptyState: byId('empty-state'),
  };

  const state = {
    desk: emptyDesk(),
    selectedId: null,
    tab: 'jobs',
    busy: false,
    loading: true,
    receipt: null,
    shownErrors: {},
    timer: null,
    attempts: 0,
  };

  const setText = (node, value) => {
    if (node) node.textContent = value;
  };

  function formatWhen(value) {
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return 'Time not recorded';
    return new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Europe/London',
    }).format(time);
  }

  function serviceLabel(type) {
    const services = state.desk.business.services;
    return Object.hasOwn(services, type) ? services[type].label : type || 'Service not set';
  }

  function emptyState(title, copy) {
    const wrap = doc.createElement('div');
    wrap.className = 'empty';
    const heading = doc.createElement('p');
    heading.className = 'empty-title';
    heading.textContent = title;
    const body = doc.createElement('p');
    body.textContent = copy;
    wrap.append(heading, body);
    return wrap;
  }

  function updateSubmit() {
    nodes.submit.disabled =
      state.busy || Object.keys(state.desk.business.services).length === 0;
  }

  function renderBusiness() {
    const name = state.desk.business.name;
    setText(nodes.businessName, name || (state.loading ? 'Loading business…' : 'Business profile not loaded'));
    doc.title = name ? `Enquiry desk · ${name}` : 'Enquiry desk · Intake Relay';
    renderServices();
  }

  function renderServices() {
    const entries = serviceEntries(state.desk.business);
    const select = nodes.serviceType;
    const previous = select.value;
    select.replaceChildren();

    if (entries.length === 0) {
      const option = doc.createElement('option');
      option.value = '';
      option.textContent = state.loading ? 'Loading services…' : 'No services configured';
      select.appendChild(option);
      select.disabled = true;
    } else {
      select.disabled = false;
      const placeholder = doc.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Choose a service';
      select.appendChild(placeholder);
      for (const entry of entries) {
        const option = doc.createElement('option');
        option.value = entry.key;
        option.textContent = entry.review ? `${entry.label} · review` : entry.label;
        select.appendChild(option);
      }
      if (entries.some((entry) => entry.key === previous)) select.value = previous;
    }
    updateSubmit();
  }

  function renderTabs() {
    const jobsActive = state.tab === 'jobs';
    nodes.tabJobs.classList.toggle('is-active', jobsActive);
    nodes.tabJobs.setAttribute('aria-selected', String(jobsActive));
    nodes.tabJobs.tabIndex = jobsActive ? 0 : -1;
    nodes.tabInbox.classList.toggle('is-active', !jobsActive);
    nodes.tabInbox.setAttribute('aria-selected', String(!jobsActive));
    nodes.tabInbox.tabIndex = jobsActive ? -1 : 0;
    nodes.panelJobs.hidden = !jobsActive;
    nodes.panelInbox.hidden = jobsActive;
  }

  function block(title, value, kind) {
    const wrap = doc.createElement('section');
    wrap.className = `block block-${kind}`;
    const heading = doc.createElement('h4');
    heading.textContent = title;
    const body = doc.createElement(kind === 'draft' ? 'blockquote' : 'p');
    body.textContent = value || 'Nothing recorded yet.';
    wrap.append(heading, body);
    return wrap;
  }

  function jobCard(job) {
    const card = doc.createElement('article');
    card.className = 'job-card';

    const head = doc.createElement('header');
    head.className = 'job-head';
    const who = doc.createElement('div');
    const name = doc.createElement('h3');
    name.textContent = job.name || 'Unnamed enquiry';
    const service = doc.createElement('p');
    service.className = 'job-service';
    service.textContent = serviceLabel(job.service_type);
    who.append(name, service);
    const view = statusView(job.status);
    const badge = doc.createElement('span');
    badge.className = `badge tone-${view.tone}`;
    badge.textContent = statusPill(job.status);
    head.append(who, badge);
    card.appendChild(head);

    const time = doc.createElement('p');
    time.className = 'job-time';
    time.textContent = `${formatWhen(job.created_at)} · ${job.status}`;
    card.appendChild(time);

    const facts = doc.createElement('dl');
    facts.className = 'facts';
    for (const fact of jobFacts(job, state.desk.business)) {
      const term = doc.createElement('dt');
      term.textContent = fact.label;
      const detail = doc.createElement('dd');
      detail.textContent = fact.value;
      if (fact.label === 'n8n execution' || fact.label === 'SQLite record') detail.className = 'mono';
      facts.append(term, detail);
    }
    card.appendChild(facts);

    const model = modelView(job);
    const note = doc.createElement('p');
    note.className = 'model-note';
    note.textContent = model.note;
    card.appendChild(note);

    card.appendChild(block('Message', job.message, 'message'));
    card.appendChild(block('Draft reply', job.draft, 'draft'));

    const hold = priceHold(job.status, job);
    if (hold) {
      const note = doc.createElement('p');
      note.className = 'hold';
      note.textContent = hold;
      card.appendChild(note);
    }

    return card;
  }

  function renderJobs() {
    const current = resolveSelectedJob(state.desk, state.selectedId);
    nodes.current.replaceChildren();
    if (!current) {
      if (nodes.emptyState) {
        nodes.current.appendChild(nodes.emptyState.content.cloneNode(true));
      } else {
        nodes.current.appendChild(
          emptyState('No enquiries yet', 'Send the form on the left to open the first job.'),
        );
      }
      nodes.recentHead.hidden = true;
      nodes.recent.replaceChildren();
      return;
    }

    nodes.current.appendChild(jobCard(current));
    const others = state.desk.jobs.filter((job) => job.intake_id !== current.intake_id);
    nodes.recentHead.hidden = others.length === 0;
    nodes.latestButton.hidden = current.intake_id === state.desk.jobs[0]?.intake_id;
    nodes.recent.replaceChildren();

    for (const job of others.slice(0, 6)) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'recent-job';
      button.addEventListener('click', () => {
        state.selectedId = job.intake_id;
        renderJobs();
      });
      const title = doc.createElement('span');
      title.className = 'recent-title';
      title.textContent = job.name || 'Unnamed enquiry';
      const meta = doc.createElement('span');
      meta.className = 'recent-meta';
      meta.textContent = `${serviceLabel(job.service_type)} · ${statusView(job.status).label}`;
      button.append(title, meta);
      nodes.recent.appendChild(button);
    }
  }

  function renderInbox() {
    nodes.inbox.replaceChildren();
    if (state.desk.inbox.length === 0) {
      nodes.inbox.appendChild(
        emptyState(
          'No test mail yet',
          'Captured loopback mail appears here after the relay accepts an enquiry.',
        ),
      );
      return;
    }
    for (const mail of state.desk.inbox) {
      const item = doc.createElement('article');
      item.className = 'mail';
      const subject = doc.createElement('h3');
      subject.textContent = mail.subject || '(No subject)';
      const route = doc.createElement('p');
      route.className = 'mail-route';
      route.textContent = `${mail.from || 'Unknown sender'} → ${mail.to || 'Unknown recipient'}`;
      const body = doc.createElement('pre');
      body.className = 'mail-body';
      body.textContent = mail.body || 'No message body.';
      const id = doc.createElement('p');
      id.className = 'mail-id mono';
      id.textContent = mail.messageId || 'No message id';
      item.append(subject, route, body, id);
      nodes.inbox.appendChild(item);
    }
  }

  function render() {
    renderBusiness();
    setText(nodes.jobsCount, String(state.desk.jobs.length));
    setText(nodes.inboxCount, String(state.desk.inbox.length));
    const jobs = state.desk.jobs.length;
    const duplicates = state.desk.duplicates;
    setText(
      nodes.sqliteLine,
      `SQLite · ${jobs} job${jobs === 1 ? '' : 's'} · ${duplicates} repeat${duplicates === 1 ? '' : 's'} blocked`,
    );
    setText(
      nodes.mailLine,
      `Captured mail · ${state.desk.inbox.length} message${state.desk.inbox.length === 1 ? '' : 's'}`,
    );
    renderJobs();
    renderInbox();
    renderTabs();
    updateSubmit();
  }

  function selectTab(name) {
    state.tab = name === 'inbox' ? 'inbox' : 'jobs';
    renderTabs();
  }

  function setFormNote(value, tone = '') {
    const node = nodes.formNote;
    if (!node) return;
    node.textContent = value;
    node.className = tone ? `form-note is-${tone}` : 'form-note';
    node.hidden = value === '';
  }

  function fieldNodes() {
    return {
      name: nodes.name,
      contact: nodes.email,
      email: nodes.email,
      phone: nodes.phone,
      service_type: nodes.serviceType,
      urgency: nodes.urgency,
      message: nodes.message,
      consent: nodes.consent,
    };
  }

  function applyFieldErrors(errors) {
    state.shownErrors = errors;
    const entries = Object.entries(errors);
    nodes.formError.textContent = entries.map(([, message]) => message).join(' ');
    nodes.formError.hidden = entries.length === 0;
    for (const [key, node] of Object.entries(fieldNodes())) {
      if (errors[key]) node.setAttribute('aria-invalid', 'true');
      else node.removeAttribute('aria-invalid');
    }
  }

  function clearErrors() {
    applyFieldErrors({});
  }

  function showFieldErrors(errors) {
    applyFieldErrors(errors);
    const first = Object.entries(errors)
      .map(([key]) => fieldNodes()[key])
      .find(Boolean);
    if (first) first.focus();
  }

  function readFields() {
    return {
      name: nodes.name.value,
      company: nodes.company.value,
      email: nodes.email.value,
      phone: nodes.phone.value,
      service_type: nodes.serviceType.value,
      urgency: nodes.urgency.value,
      message: nodes.message.value,
      consent: nodes.consent.checked,
    };
  }

  function describeCode(code, status) {
    if (code === 'DEMO_HEADER_REQUIRED' || code === 'UNTRUSTED_ORIGIN')
      return 'The desk refused the request. Open this page from the local relay address.';
    if (code === 'IDENTITY_CONFLICT')
      return 'Blocked · this enquiry conflicts with an existing contact record. No job was created.';
    if (
      code === 'INVALID_JSON' ||
      code === 'INVALID_COMMAND' ||
      code === 'INVALID_ENQUIRY' ||
      code === 'INVALID_REQUEST'
    )
      return 'The desk could not read the enquiry. Check the fields and try again.';
    if (code === 'BRIDGE_FAILED' || code === 'UPSTREAM_INVALID')
      return 'The relay did not finish the request. No second job is created; try again.';
    if (status === 413) return 'The enquiry is too large. Shorten the message.';
    if (status >= 500) return 'The relay did not finish the request. No second job is created; try again.';
    return `The desk rejected the request (${code}).`;
  }

  async function postJson(path, body) {
    let response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers: API_HEADERS,
        body: JSON.stringify(body),
        credentials: 'same-origin',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new DeskError('network', 'The desk could not be reached. Check that the local relay is running.');
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const code = data && typeof data.error === 'string' ? data.error : 'REQUEST_FAILED';
      throw new DeskError(code, describeCode(code, response.status));
    }
    if (!data || typeof data !== 'object')
      throw new DeskError('bad_response', 'The desk returned an unreadable response.');
    return data;
  }

  function describeError(error) {
    return error instanceof DeskError
      ? error.message
      : 'Something interrupted the request. Check the local relay and try again.';
  }

  function showDeskError(message) {
    nodes.deskError.replaceChildren();
    const copy = doc.createElement('span');
    copy.textContent = message;
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = 'link-button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      void refreshDesk();
    });
    nodes.deskError.append(copy, retry);
    nodes.deskError.hidden = false;
  }

  function clearDeskError() {
    nodes.deskError.textContent = '';
    nodes.deskError.hidden = true;
  }

  async function refreshDesk() {
    state.loading = true;
    renderBusiness();
    try {
      const snapshot = await postJson('/api/desk', {});
      state.desk = normaliseDesk(snapshot);
      clearDeskError();
      return true;
    } catch (error) {
      showDeskError(describeError(error));
      return false;
    } finally {
      state.loading = false;
      render();
    }
  }

  function stopPolling() {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
  }

  function schedulePoll() {
    const receipt = state.receipt;
    if (!receipt || !receipt.intake_id) return;
    const current = state.desk.jobs.find((job) => job.intake_id === receipt.intake_id);
    const status = current?.status ?? receipt.status;
    if (!shouldPoll(status, state.attempts)) return;
    state.timer = setTimeout(async () => {
      state.timer = null;
      state.attempts += 1;
      const reachable = await refreshDesk();
      if (reachable) schedulePoll();
    }, pollDelay(state.attempts));
  }

  function startPolling() {
    stopPolling();
    state.attempts = 0;
    schedulePoll();
  }

  async function send() {
    const fields = readFields();
    const prepared = enquiryBody(crypto.randomUUID(), fields, state.desk.business.services);
    clearErrors();
    setFormNote('');
    if (!prepared.ok) {
      showFieldErrors(prepared.errors);
      return;
    }

    state.busy = true;
    updateSubmit();
    setFormNote('Sending the enquiry…');
    try {
      const receipt = normaliseReceipt(await postJson('/api/enquiries', prepared.body));
      state.receipt = receipt;
      state.selectedId = receipt.intake_id || state.selectedId;
      state.tab = 'jobs';
      const tone = receipt.duplicate ? 'repeat' : receipt.status === 'BLOCKED' ? 'blocked' : 'new';
      setFormNote(repeatNotice(receipt), tone);
      await refreshDesk();
      startPolling();
    } catch (error) {
      setFormNote('');
      nodes.formError.textContent = describeError(error);
      nodes.formError.hidden = false;
    } finally {
      state.busy = false;
      updateSubmit();
    }
  }

  function handleEdit() {
    const feedback = editFeedback(
      state.shownErrors,
      readFields(),
      state.desk.business.services,
      state.receipt,
    );
    applyFieldErrors(feedback.errors);
    if (feedback.clearNote) setFormNote('');
  }

  for (const node of [
    nodes.name,
    nodes.company,
    nodes.email,
    nodes.phone,
    nodes.serviceType,
    nodes.urgency,
    nodes.message,
    nodes.consent,
  ]) {
    node.addEventListener('input', handleEdit);
    node.addEventListener('change', handleEdit);
  }

  nodes.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.busy) void send();
  });

  nodes.tabJobs.addEventListener('click', () => selectTab('jobs'));
  nodes.tabInbox.addEventListener('click', () => selectTab('inbox'));
  nodes.tabs.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = state.tab === 'jobs' ? 'inbox' : 'jobs';
    selectTab(next);
    (next === 'jobs' ? nodes.tabJobs : nodes.tabInbox).focus();
  });

  nodes.latestButton.addEventListener('click', () => {
    state.selectedId = null;
    renderJobs();
  });

  render();
  void refreshDesk();
}

if (typeof document !== 'undefined') initDesk(document);
