// Canonical validation used unchanged by the browser form and the Node server.
// Keep this file free of Node-only imports and framework syntax.

const SIMPLE_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const RESERVED_SUFFIXES = ['.test', '.invalid', '.example', '.localhost'];

export function collapse(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

export function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !SIMPLE_EMAIL.test(email)) return '';
  const local = email.slice(0, email.lastIndexOf('@'));
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '';
  return email;
}

export function isReservedEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
  return domain === 'localhost' || RESERVED_SUFFIXES.some((suffix) => domain.endsWith(suffix));
}

export function normalizePhone(value, defaultCountry = 'GB') {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) return '';
  if (!/^\+?[0-9().\-\s]+$/.test(trimmed)) return '';
  let digits = trimmed.replace(/[^0-9+]/g, '');
  if (digits.indexOf('+') > 0 || (digits.match(/\+/g) || []).length > 1) return '';
  if (digits.startsWith('+')) {
    digits = '+' + digits.slice(1).replace(/\D/g, '');
  } else {
    const plain = digits.replace(/\D/g, '');
    if (defaultCountry === 'GB' && plain.startsWith('0')) digits = '+44' + plain.slice(1);
    else return '';
  }
  const count = digits.length - 1;
  if (count < 8 || count > 15 || digits.startsWith('+0')) return '';
  if (defaultCountry === 'GB' && digits.startsWith('+44')) {
    const national = digits.slice(3);
    if (!/^(?:1\d{8,9}|7\d{9})$/.test(national)) return '';
  }
  return digits;
}

export function validateEnquiry(raw, options = {}) {
  const errors = {};
  const input = raw && typeof raw === 'object' ? raw : {};
  const name = collapse(input.name);
  if (name.length < 2) errors.name = 'Enter your full name.';
  else if (name.length > 120) errors.name = 'Keep your name under 120 characters.';

  const email = normalizeEmail(input.email);
  if (!String(input.email ?? '').trim()) errors.email = 'Enter your email address.';
  else if (!email) errors.email = 'Enter a valid email address, such as name@example.com.';
  else if (options.capture === true && !isReservedEmail(email)) {
    errors.email = 'Capture mode accepts test addresses ending in .test only.';
  }

  const phone = normalizePhone(input.phone, options.defaultCountry || 'GB');
  if (!String(input.phone ?? '').trim()) errors.phone = 'Enter your phone number.';
  else if (!phone) errors.phone = 'Enter a UK number such as 07700 900101, or an international number starting with +.';

  const services = Array.isArray(options.services) ? options.services : [];
  const serviceType = typeof input.serviceType === 'string' ? input.serviceType : '';
  if (!serviceType || (services.length > 0 && !services.includes(serviceType))) {
    errors.serviceType = 'Choose the type of help you need.';
  }

  const message = collapse(input.message);
  if (message.length < 10) errors.message = 'Tell us a little more about the problem.';
  else if (message.length > 4000) errors.message = 'Keep your message under 4,000 characters.';

  const prefRaw = typeof input.contactPreference === 'string' ? input.contactPreference : 'email';
  const contactPreference = prefRaw === '' ? 'email' : prefRaw;
  if (!['email', 'phone'].includes(contactPreference)) {
    errors.contactPreference = 'Choose email or phone for our reply.';
  }

  const appointmentPreference = collapse(input.appointmentPreference);
  if (appointmentPreference.length > 500) {
    errors.appointmentPreference = 'Keep appointment details under 500 characters.';
  }

  if (Object.keys(errors).length > 0) return { errors };
  return {
    value: {
      name, email, phone, serviceType, message, contactPreference, appointmentPreference,
    },
  };
}
