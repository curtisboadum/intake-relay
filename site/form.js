(function (root) {
  'use strict';

  const ENDPOINT = '/enquiry';
  const MESSAGE_LIMIT = 5000;
  const FIELD_ORDER = ['name', 'email', 'phone', 'service_type', 'urgency', 'message', 'consent'];

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function serviceIds(services) {
    return (services || [])
      .map((service) => (typeof service === 'string' ? service : service && service.id))
      .filter((id) => typeof id === 'string' && id.length > 0);
  }

  function validate(input, services) {
    const source = input || {};
    const errors = {};

    const name = text(source.name);
    if (!name) errors.name = 'Enter your name.';
    else if (name.length > 120) errors.name = 'Keep your name to 120 characters or fewer.';

    const email = text(source.email);
    if (!email) errors.email = 'Enter your email address.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.email = 'Enter a valid email address, for example name@example.test.';
    }

    const phone = text(source.phone);
    if (phone && !/^\+[1-9]\d{6,14}$/.test(phone.replace(/[\s().-]/g, ''))) {
      errors.phone = 'Start the number with + and the country code, or leave it blank.';
    }

    const serviceType = text(source.service_type);
    if (!serviceType) errors.service_type = 'Choose a service.';
    else if (!serviceIds(services).includes(serviceType)) {
      errors.service_type = 'Choose one of the listed services.';
    }

    const urgency = text(source.urgency) || 'normal';
    if (urgency !== 'normal' && urgency !== 'high') {
      errors.urgency = 'Choose a normal or urgent request.';
    }

    const message = text(source.message);
    if (!message) errors.message = 'Tell us a little about what you need.';
    else if (message.length > MESSAGE_LIMIT) {
      errors.message = 'Keep your message to 5,000 characters or fewer.';
    }

    if (source.consent !== true) {
      errors.consent = 'Tick the box so we can reply about your enquiry.';
    }

    if (Object.keys(errors).length > 0) return { ok: false, errors };

    return {
      ok: true,
      payload: {
        name,
        email,
        phone,
        service_type: serviceType,
        urgency,
        message,
        consent: true,
      },
    };
  }

  function interpretResponse(status) {
    if (status === 202) return 'received';
    if (status === 400) return 'invalid';
    if (status === 409) return 'conflict';
    if (status === 429) return 'rate_limited';
    return 'unavailable';
  }

  async function sendEnquiry({ fetchImpl, requestId, payload }) {
    const response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ requestId, payload }),
    });
    return { status: response.status };
  }

  function stableKey(payload) {
    return JSON.stringify(Object.keys(payload).sort().map((key) => [key, payload[key]]));
  }

  function notify(view, method, ...args) {
    if (view && typeof view[method] === 'function') view[method](...args);
  }

  function createEnquiryController({ readInput, services, send, view, crypto }) {
    let inFlight = false;
    let lastAttempt = null;

    async function submit() {
      if (inFlight) return { kind: 'busy' };

      const checked = validate(readInput(), services);
      if (!checked.ok) {
        notify(view, 'showErrors', checked.errors);
        notify(view, 'showStatus', 'error', 'Please check the highlighted fields.');
        const first = FIELD_ORDER.find((field) => checked.errors[field]);
        if (first) notify(view, 'focusField', first);
        return { kind: 'invalid' };
      }

      notify(view, 'showErrors', {});
      const payload = checked.payload;
      const key = stableKey(payload);
      const requestId =
        lastAttempt && lastAttempt.key === key ? lastAttempt.requestId : crypto.randomUUID();
      lastAttempt = { key, requestId };

      inFlight = true;
      notify(view, 'setBusy', true);
      try {
        let response;
        try {
          response = await send(requestId, payload);
        } catch {
          notify(
            view,
            'showStatus',
            'error',
            'We could not reach the office. Check your connection and try again.',
          );
          return { kind: 'network', requestId };
        }

        const kind = interpretResponse(response.status);

        if (kind === 'received') {
          lastAttempt = null;
          notify(view, 'clearPersonal');
          notify(view, 'showReceipt', requestId);
          notify(view, 'showStatus', 'success', 'Your enquiry has been received.');
          return { kind, requestId };
        }

        if (kind === 'rate_limited') {
          notify(view, 'showStatus', 'error', 'Too many attempts. Please wait a moment and try again.');
          return { kind, requestId };
        }

        if (kind === 'unavailable') {
          notify(
            view,
            'showStatus',
            'error',
            'The office is temporarily unavailable. Your details are still here, so please try again.',
          );
          return { kind, requestId };
        }

        lastAttempt = null;
        if (kind === 'conflict') {
          notify(
            view,
            'showStatus',
            'error',
            'That enquiry could not be matched. Please check your details and try again.',
          );
        } else {
          notify(
            view,
            'showStatus',
            'error',
            'Some details were not accepted. Please check the form and try again.',
          );
        }
        return { kind, requestId };
      } finally {
        inFlight = false;
        notify(view, 'setBusy', false);
      }
    }

    return { submit };
  }

  function initBrowser() {
    const doc = root.document;
    const form = doc.getElementById('enquiry-form');
    if (!form) return;

    const statusEl = doc.getElementById('status');
    const receipt = doc.getElementById('receipt');
    const submitButton = doc.getElementById('submit');
    const newEnquiryButton = doc.getElementById('new-enquiry');
    const brandName = doc.getElementById('brand-name');
    const brandServices = doc.getElementById('brand-services');
    const serviceSelect = doc.getElementById('service_type');
    const messageField = doc.getElementById('message');
    const messageCount = doc.getElementById('message-count');
    const formTitle = doc.getElementById('form-title');
    const formEyebrow = doc.getElementById('form-eyebrow');
    const services = [];
    let focusedBeforeBusy = null;

    function field(id) {
      return doc.getElementById(id);
    }

    function controlsFor(name) {
      if (name === 'urgency') {
        return Array.from(form.querySelectorAll('input[name="urgency"]'));
      }
      const control = field(name);
      return control ? [control] : [];
    }

    function setFieldMessage(name, message) {
      const errorEl = field(name + '-error');
      if (errorEl) errorEl.textContent = message;
      for (const control of controlsFor(name)) {
        if (message) control.setAttribute('aria-invalid', 'true');
        else control.removeAttribute('aria-invalid');
      }
    }

    function clearStatus() {
      statusEl.textContent = '';
      delete statusEl.dataset.kind;
      delete statusEl.dataset.locked;
    }

    function setServices(list) {
      services.length = 0;
      const placeholder = doc.createElement('option');
      placeholder.value = '';
      serviceSelect.replaceChildren(placeholder);
      brandServices.replaceChildren();

      for (const entry of list) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.label !== 'string') continue;
        services.push({ id: entry.id, label: entry.label });

        const option = doc.createElement('option');
        option.value = entry.id;
        option.textContent = entry.label;
        serviceSelect.appendChild(option);

        const item = doc.createElement('li');
        item.textContent = entry.label;
        brandServices.appendChild(item);
      }

      placeholder.textContent = services.length > 0 ? 'Choose a service' : 'No services available';
      serviceSelect.disabled = services.length === 0;
    }

    function readInput() {
      const urgency = form.querySelector('input[name="urgency"]:checked');
      return {
        name: field('name').value,
        email: field('email').value,
        phone: field('phone').value,
        service_type: field('service_type').value,
        urgency: urgency ? urgency.value : 'normal',
        message: field('message').value,
        consent: field('consent').checked,
      };
    }

    const view = {
      showErrors(errors) {
        for (const name of FIELD_ORDER) {
          const message = errors && errors[name] ? String(errors[name]) : '';
          setFieldMessage(name, message);
        }
      },

      clearFieldError(name) {
        setFieldMessage(name, '');
      },

      setBusy(busy) {
        form.setAttribute('aria-busy', busy ? 'true' : 'false');
        submitButton.textContent = busy ? 'Sending…' : 'Send enquiry';

        const controls = [];
        for (const name of FIELD_ORDER) controls.push(...controlsFor(name));
        controls.push(submitButton);

        if (busy) {
          focusedBeforeBusy = doc.activeElement;
          for (const control of controls) {
            control.dataset.wasDisabled = control.disabled ? 'true' : 'false';
            control.disabled = true;
          }
          return;
        }

        for (const control of controls) {
          control.disabled = control.dataset.wasDisabled === 'true';
          delete control.dataset.wasDisabled;
        }
        const target = focusedBeforeBusy;
        focusedBeforeBusy = null;
        if (receipt.hidden && target && typeof target.focus === 'function' && !target.disabled) {
          target.focus();
        }
      },

      showStatus(kind, message) {
        if (kind === 'success') {
          clearStatus();
          return;
        }
        statusEl.textContent = message;
        statusEl.dataset.kind = kind;
        delete statusEl.dataset.locked;
      },

      showReceipt() {
        clearStatus();
        form.hidden = true;
        if (formTitle) formTitle.hidden = true;
        if (formEyebrow) formEyebrow.hidden = true;
        receipt.hidden = false;
        receipt.focus();
      },

      clearPersonal() {
        form.reset();
        view.showErrors({});
        if (messageCount) messageCount.textContent = '0 / 5000';
      },

      focusField(name) {
        const target =
          name === 'urgency'
            ? form.querySelector('input[name="urgency"]')
            : field(name);
        if (target) target.focus();
      },
    };

    const controller = createEnquiryController({
      readInput,
      services,
      crypto: root.crypto,
      view,
      send: (requestId, payload) =>
        sendEnquiry({ fetchImpl: root.fetch.bind(root), requestId, payload }),
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      controller.submit();
    });

    function handleEdit(name) {
      view.clearFieldError(name);
      if (statusEl.dataset.locked === 'true') return;
      if (statusEl.dataset.kind === 'error' || validate(readInput(), services).ok) {
        clearStatus();
      }
    }

    for (const name of FIELD_ORDER) {
      for (const control of controlsFor(name)) {
        const eventName =
          control.tagName === 'SELECT' || control.type === 'checkbox' || control.type === 'radio'
            ? 'change'
            : 'input';
        control.addEventListener(eventName, () => handleEdit(name));
      }
    }

    if (messageField && messageCount) {
      messageField.addEventListener('input', () => {
        messageCount.textContent = String(messageField.value.length) + ' / 5000';
      });
    }

    if (newEnquiryButton) {
      newEnquiryButton.addEventListener('click', () => {
        receipt.hidden = true;
        form.hidden = false;
        if (formTitle) formTitle.hidden = false;
        if (formEyebrow) formEyebrow.hidden = false;
        clearStatus();
        form.reset();
        view.showErrors({});
        if (messageCount) messageCount.textContent = '0 / 5000';
        field('name').focus();
      });
    }

    root
      .fetch('/brand', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      })
      .then((response) => {
        if (!response.ok) throw new Error('brand unavailable');
        return response.json();
      })
      .then((brand) => {
        if (!brand || typeof brand !== 'object') throw new Error('brand unavailable');
        if (typeof brand.name === 'string') brandName.textContent = brand.name;
        setServices(Array.isArray(brand.services) ? brand.services : []);
      })
      .catch(() => {
        view.showStatus('error', 'The service list could not be loaded. Please refresh the page.');
        statusEl.dataset.locked = 'true';
        serviceSelect.disabled = true;
      });
  }

  root.CustomerEnquiry = {
    validate,
    interpretResponse,
    sendEnquiry,
    createEnquiryController,
  };

  if (root.document) {
    if (root.document.readyState === 'loading') {
      root.document.addEventListener('DOMContentLoaded', initBrowser);
    } else {
      initBrowser();
    }
  }
})(globalThis);
