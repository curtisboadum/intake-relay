// Business profile contract for the private single-business deployment.
// A profile comes from trusted admin configuration, never from a public form:
// it may name the sender and service queues, but never a recipient, transport
// credential or arbitrary path. Node built-ins only.

export interface BusinessService {
  label: string;
  queue: string;
  review: boolean;
}

export interface BusinessProfile {
  id: string;
  name: string;
  from: string;
  subject: string;
  services: Record<string, BusinessService>;
  dedupeWindowMinutes: number;
}

const TOP_LEVEL_FIELDS = ['id', 'name', 'from', 'subject', 'services', 'dedupeWindowMinutes'] as const;
const SERVICE_FIELDS = ['label', 'queue', 'review'] as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

// Control, format, line and paragraph separators: header injection, bidi
// spoofing and zero-width characters are all rejected.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HTML = /[<>]/;
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

// Pricing work always needs a human before a reply leaves the desk. The rule
// covers the service id and its visible label, so a quote cannot hide behind a
// neutral key.
const PRICING_WORD =
  /(?:^|[^a-z])(?:quote|quotation|quotes|price|prices|pricing|estimate|estimates)(?:[^a-z]|$)/i;

const LIMITS = {
  id: 40,
  name: 80,
  from: 254,
  subject: 120,
  label: 60,
  queue: 40,
  services: 50,
} as const;

const DEDUPE_MINUTES = { min: 1, max: 1440 } as const;

function fail(message: string): never {
  throw new Error(`business profile: ${message}`);
}

// Error messages name the offending field but never echo an unbounded value.
function shownKey(key: string): string {
  return JSON.stringify(key.slice(0, 40));
}

function plainRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${path} must be a plain object`);
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${path} must be a plain object`);
  if (Object.getOwnPropertySymbols(value).length > 0) fail(`${path} must not use symbol keys`);

  // Only own enumerable data properties are JSON-shaped. This check runs
  // before any value is read, so an accessor can never execute.
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== Object.keys(value).length) {
    fail(`${path} must contain only enumerable properties`);
  }
  for (const key of names) {
    if (FORBIDDEN_KEYS.has(key)) fail(`${path} contains prototype key "${key}"`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      fail(`${path}.${shownKey(key)} must be a data property`);
    }
  }

  return value as Record<string, unknown>;
}

function closedFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    fail(`${path} has unsupported field(s): ${unknown.sort().map(shownKey).join(', ')}`);
  }
  for (const field of allowed) {
    if (!Object.hasOwn(record, field)) fail(`${path} is missing ${field}`);
  }
}

// Shared text checks without a length bound.
function plainText(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(`${path} must be a string`);
  if (value.trim().length === 0) fail(`${path} must not be blank`);
  if (value !== value.trim()) fail(`${path} must not have leading or trailing whitespace`);
  if (UNSAFE_TEXT.test(value)) fail(`${path} must not contain control characters`);
  if (HTML.test(value)) fail(`${path} must not contain HTML`);
  return value;
}

function boundedText(value: unknown, path: string, max: number): string {
  const text = plainText(value, path);
  if (text.length > max) fail(`${path} must be at most ${max} characters`);
  return text;
}

function kebabCase(value: unknown, path: string, max: number): string {
  const text = plainText(value, path);
  if (!KEBAB_CASE.test(text)) fail(`${path} must be lowercase kebab-case`);
  if (text.length > max) {
    fail(`${path} must be lowercase kebab-case and at most ${max} characters`);
  }
  return text;
}

function snakeCase(value: unknown, path: string, max: number): string {
  const text = plainText(value, path);
  if (!SNAKE_CASE.test(text)) fail(`${path} must be lowercase snake_case`);
  if (text.length > max) {
    fail(`${path} must be lowercase snake_case and at most ${max} characters`);
  }
  return text;
}

export function mailbox(value: unknown, path: string): string {
  const address = boundedText(value, path, LIMITS.from);
  const at = address.indexOf('@');

  if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1) {
    fail(`${path} must be a valid mailbox`);
  }

  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  const labels = domain.split('.');
  if (local.length > 64 || !LOCAL_PART.test(local)) fail(`${path} must be a valid mailbox`);
  if (labels.length < 2 || labels[labels.length - 1].length < 2) {
    fail(`${path} must be a valid mailbox`);
  }
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) fail(`${path} must be a valid mailbox`);

  return address;
}

function boundedInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${path} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateServices(value: unknown, path: string): Record<string, BusinessService> {
  const record = plainRecord(value, path);
  const keys = Object.keys(record);

  if (keys.length === 0) fail(`${path} must contain at least one service`);
  if (keys.length > LIMITS.services) {
    fail(`${path} must contain at most ${LIMITS.services} services`);
  }

  const services: Record<string, BusinessService> = {};
  for (const key of keys) {
    const id = snakeCase(key, `${path} key`, LIMITS.id);
    const servicePath = `${path}.${id}`;
    const service = plainRecord(record[key], servicePath);

    closedFields(service, SERVICE_FIELDS, servicePath);
    const label = boundedText(service.label, `${servicePath}.label`, LIMITS.label);
    const queue = snakeCase(service.queue, `${servicePath}.queue`, LIMITS.queue);

    if (typeof service.review !== 'boolean') {
      fail(`${servicePath}.review must be a boolean`);
    }
    if ((PRICING_WORD.test(id) || PRICING_WORD.test(label)) && service.review !== true) {
      fail(`${servicePath}.review must be true for pricing services`);
    }

    services[id] = Object.freeze({ label, queue, review: service.review });
  }

  return Object.freeze(services);
}

export function validateBusiness(raw: unknown): BusinessProfile {
  const record = plainRecord(raw, 'profile');
  closedFields(record, TOP_LEVEL_FIELDS, 'profile');

  const id = kebabCase(record.id, 'id', LIMITS.id);
  const name = boundedText(record.name, 'name', LIMITS.name);
  const from = mailbox(record.from, 'from');
  const subject = boundedText(record.subject, 'subject', LIMITS.subject);
  const services = validateServices(record.services, 'services');
  const dedupeWindowMinutes = boundedInteger(
    record.dedupeWindowMinutes,
    'dedupeWindowMinutes',
    DEDUPE_MINUTES.min,
    DEDUPE_MINUTES.max,
  );

  return Object.freeze({ id, name, from, subject, services, dedupeWindowMinutes });
}
