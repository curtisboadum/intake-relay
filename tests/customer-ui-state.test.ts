import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const FORM_SRC = readFileSync(new URL('../site/form.js', import.meta.url), 'utf8');
const UUID = '11111111-1111-4111-8111-111111111111';

type Listener = (event: { type: string; preventDefault(): void; target: unknown }) => void;

class FakeElement {
  tagName: string;
  doc: FakeDocument;
  id = '';
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  children: FakeElement[] = [];
  textContent = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  type = '';
  name = '';
  form: FakeElement | null = null;
  parent: FakeElement | null = null;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.doc = doc;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  getAttribute(name: string) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  addEventListener(type: string, listener: Listener) {
    (this.listeners[type] ||= []).push(listener);
  }

  dispatch(type: string) {
    for (const listener of this.listeners[type] || []) {
      listener({ type, preventDefault() {}, target: this });
    }
  }

  focus() {
    this.doc.activeElement = this;
  }

  appendChild(child: FakeElement) {
    this.children.push(child);
    child.parent = this;
    return child;
  }

  replaceChildren(...children: FakeElement[]) {
    this.children = children;
    for (const child of children) child.parent = this;
  }

  querySelector(selector: string) {
    return this.doc.query(this, selector)[0] || null;
  }

  querySelectorAll(selector: string) {
    return this.doc.query(this, selector);
  }

  reset() {
    for (const element of this.doc.elements) {
      if (element.form !== this) continue;
      if (element.tagName === 'INPUT' && (element.type === 'checkbox' || element.type === 'radio')) {
        element.checked = false;
      } else {
        element.value = '';
      }
    }
  }
}

class FakeDocument {
  readyState = 'complete';
  activeElement: FakeElement | null = null;
  elements: FakeElement[] = [];

  createElement(tagName: string) {
    const element = new FakeElement(tagName, this);
    this.elements.push(element);
    return element;
  }

  getElementById(id: string) {
    return this.elements.find((element) => element.id === id) || null;
  }

  addEventListener() {}

  query(_scope: FakeElement, selector: string): FakeElement[] {
    if (selector === 'input[name="urgency"]') {
      return this.elements.filter((element) => element.tagName === 'INPUT' && element.name === 'urgency');
    }
    if (selector === 'input[name="urgency"]:checked') {
      return this.elements.filter(
        (element) => element.tagName === 'INPUT' && element.name === 'urgency' && element.checked,
      );
    }
    throw new Error(`unsupported selector: ${selector}`);
  }
}

type SetupOptions = { send?: () => Promise<{ status: number }> };

async function setup(options: SetupOptions = {}) {
  const doc = new FakeDocument();

  function add(tagName: string, id: string) {
    const element = doc.createElement(tagName);
    element.setAttribute('id', id);
    return element;
  }

  const form = add('form', 'enquiry-form');
  const status = add('p', 'status');
  const receipt = add('section', 'receipt');
  receipt.hidden = true;
  const receiptReference = add('p', 'receipt-reference');
  const submit = add('button', 'submit');
  const newEnquiry = add('button', 'new-enquiry');
  const brandName = add('p', 'brand-name');
  const brandServices = add('ul', 'brand-services');
  const serviceSelect = add('select', 'service_type');
  const message = add('textarea', 'message');
  const messageCount = add('span', 'message-count');
  const formTitle = add('h2', 'form-title');
  const formEyebrow = add('p', 'form-eyebrow');

  const name = add('input', 'name');
  const email = add('input', 'email');
  const phone = add('input', 'phone');
  const consent = add('input', 'consent');
  consent.type = 'checkbox';

  const urgencyNormal = doc.createElement('input');
  urgencyNormal.name = 'urgency';
  urgencyNormal.type = 'radio';
  urgencyNormal.value = 'normal';
  urgencyNormal.checked = true;

  const urgencyHigh = doc.createElement('input');
  urgencyHigh.name = 'urgency';
  urgencyHigh.type = 'radio';
  urgencyHigh.value = 'high';

  for (const control of [
    name,
    email,
    phone,
    consent,
    serviceSelect,
    message,
    submit,
    urgencyNormal,
    urgencyHigh,
  ]) {
    control.form = form;
  }

  for (const field of ['name', 'email', 'phone', 'service_type', 'urgency', 'message', 'consent']) {
    add('p', `${field}-error`);
  }

  const brand = { name: 'North Studio', services: [{ id: 'boiler_repair', label: 'Boiler repair' }] };
  const fetch = (url: string) => {
    if (url === '/brand') return Promise.resolve({ ok: true, json: async () => brand });
    if (url === '/enquiry') {
      if (options.send) return options.send();
      return Promise.resolve({ status: 202 });
    }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  };

  runInNewContext(FORM_SRC, { console, document: doc, fetch, crypto: { randomUUID: () => UUID } }, {
    filename: 'site/form.js',
  });
  await new Promise((resolve) => setImmediate(resolve));

  return {
    doc,
    form,
    status,
    receipt,
    receiptReference,
    submit,
    newEnquiry,
    brandName,
    brandServices,
    serviceSelect,
    message,
    messageCount,
    formTitle,
    formEyebrow,
    name,
    email,
    phone,
    consent,
    urgencyNormal,
    urgencyHigh,
  };
}

function fillValid(ui: Awaited<ReturnType<typeof setup>>) {
  ui.name.value = 'Jordan Miles';
  ui.email.value = 'jordan.miles@example.test';
  ui.phone.value = '+44 7700 900101';
  ui.serviceSelect.value = 'boiler_repair';
  ui.message.value = 'The boiler has stopped heating water.';
  ui.consent.checked = true;
}

test('ticking consent clears its stale error and the global status', async () => {
  const ui = await setup();
  fillValid(ui);
  ui.consent.checked = false;
  ui.form.dispatch('submit');

  assert.equal(
    ui.doc.getElementById('consent-error')?.textContent,
    'Tick the box so we can reply about your enquiry.',
  );
  assert.equal(ui.consent.getAttribute('aria-invalid'), 'true');
  assert.equal(ui.status.textContent, 'Please check the highlighted fields.');

  ui.consent.checked = true;
  ui.consent.dispatch('change');

  assert.equal(ui.doc.getElementById('consent-error')?.textContent, '');
  assert.equal(ui.consent.getAttribute('aria-invalid'), null);
  assert.equal(ui.status.textContent, '');
});

test('editing one flagged field keeps other outstanding messages', async () => {
  const ui = await setup();
  fillValid(ui);
  ui.name.value = '';
  ui.consent.checked = false;
  ui.form.dispatch('submit');

  const nameError = ui.doc.getElementById('name-error');
  const consentError = ui.doc.getElementById('consent-error');
  assert.equal(nameError?.textContent, 'Enter your name.');
  assert.equal(consentError?.textContent, 'Tick the box so we can reply about your enquiry.');
  assert.notEqual(nameError?.textContent, consentError?.textContent);

  ui.consent.checked = true;
  ui.consent.dispatch('change');

  assert.equal(consentError?.textContent, '');
  assert.equal(ui.consent.getAttribute('aria-invalid'), null);
  assert.equal(nameError?.textContent, 'Enter your name.');
  assert.equal(ui.name.getAttribute('aria-invalid'), 'true');
  assert.equal(ui.status.textContent, '');
});

test('the form is locked while the POST is pending and unlocked afterwards', async () => {
  let release: (value: { status: number }) => void = () => {};
  const ui = await setup({
    send: () => new Promise((resolve) => {
      release = resolve;
    }),
  });
  fillValid(ui);
  ui.form.dispatch('submit');

  assert.equal(ui.submit.disabled, true);
  assert.equal(ui.name.disabled, true);
  assert.equal(ui.consent.disabled, true);

  release({ status: 503 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ui.name.disabled, false);
  assert.equal(ui.consent.disabled, false);
  assert.equal(ui.submit.disabled, false);
});

test('a successful send shows one receipt without a reference and starts clean again', async () => {
  const ui = await setup();
  fillValid(ui);
  ui.form.dispatch('submit');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ui.receipt.hidden, false);
  assert.equal(ui.form.hidden, true);
  assert.equal(ui.formTitle.hidden, true);
  assert.equal(ui.receiptReference.textContent, '');
  assert.equal(ui.status.textContent, '');

  ui.newEnquiry.dispatch('click');

  assert.equal(ui.receipt.hidden, true);
  assert.equal(ui.form.hidden, false);
  assert.equal(ui.formTitle.hidden, false);
  assert.equal(ui.name.value, '');
  assert.equal(ui.consent.checked, false);
  assert.equal(ui.doc.getElementById('consent-error')?.textContent, '');
  assert.equal(ui.status.textContent, '');
  assert.equal(ui.doc.activeElement, ui.name);
});
