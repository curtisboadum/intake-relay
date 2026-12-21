// IR-04 email adapter: synthetic inbound mail to a validated intake envelope.
// No mailbox, network, rendering or model access happens here.
import { createHash } from 'node:crypto';
import { loadContract, validateAttachment, validateEnvelope } from '../contract.ts';
import { extractPdf } from './pdf.ts';
import { extractWithRules } from './rule_extractor.ts';

export interface AdaptEmailResult {
  ok: boolean;
  code: string;
  envelope?: Record<string, any>;
  provenance?: Record<string, any>;
}

const INBOUND_KEYS = [
  'event_id', 'correlation_id', 'idempotency_key', 'occurred_at', 'name', 'email', 'phone',
  'consent', 'subject', 'text', 'html', 'attachments',
] as const;
const ATTACHMENT_KEYS = ['filename', 'content_type', 'base64'] as const;

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const fail = (code: string): AdaptEmailResult => ({ ok: false, code });

// Remove script/style blocks (closed or not) before stripping tags. The content
// is never rendered, executed or fetched.
function stripHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, ' ')
    .replace(/<style\b[\s\S]*?(?:<\/style\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();
}

function decodeBase64(value: unknown, maxBytes: number): { ok: true; bytes: Buffer } | { ok: false; code: string } {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, code: 'INVALID_ATTACHMENT' };
  if (value.length % 4 !== 0) return { ok: false, code: 'INVALID_ATTACHMENT' };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return { ok: false, code: 'INVALID_ATTACHMENT' };
  const maxEncoded = Math.ceil(maxBytes / 3) * 4;
  if (value.length > maxEncoded) return { ok: false, code: 'OVERSIZE_ATTACHMENT' };
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0) return { ok: false, code: 'INVALID_ATTACHMENT' };
  if (bytes.length > maxBytes) return { ok: false, code: 'OVERSIZE_ATTACHMENT' };
  // Canonical means re-encoding gives the exact same bounded string.
  if (bytes.toString('base64') !== value) return { ok: false, code: 'INVALID_ATTACHMENT' };
  return { ok: true, bytes };
}

export function adaptEmail(email: unknown): AdaptEmailResult {
  if (!isRecord(email)) return fail('INVALID_EMAIL');
  if (Object.keys(email).some((key) => !(INBOUND_KEYS as readonly string[]).includes(key))) {
    return fail('INVALID_EMAIL');
  }

  for (const key of ['event_id', 'correlation_id', 'idempotency_key', 'occurred_at', 'name', 'subject']) {
    if (typeof email[key] !== 'string' || email[key].trim() === '') return fail('INVALID_EMAIL');
  }
  if (typeof email.email !== 'string' || typeof email.phone !== 'string') return fail('INVALID_EMAIL');
  if (typeof email.consent !== 'boolean') return fail('INVALID_EMAIL');

  const hasText = typeof email.text === 'string';
  const hasHtml = typeof email.html === 'string';
  if (hasText === hasHtml) return fail('INVALID_EMAIL');
  if (!hasText && email.text !== undefined) return fail('INVALID_EMAIL');
  if (!hasHtml && email.html !== undefined) return fail('INVALID_EMAIL');

  const bodyType = hasHtml ? 'html' : 'text';
  const rawBody = hasHtml ? email.html : email.text;
  const bodyText = hasHtml ? stripHtml(rawBody) : rawBody.trim();
  if (bodyText === '') return fail('INVALID_EMAIL');
  if (bodyText.length > loadContract().limits.max_message_chars) return fail('OVERSIZE_MESSAGE');

  const attachments = email.attachments === undefined ? [] : email.attachments;
  if (!Array.isArray(attachments) || attachments.length > 1) return fail('INVALID_ATTACHMENT');

  let pdfText = '';
  let safeName = '';
  let attachmentBytes: Buffer | undefined;
  if (attachments.length === 1) {
    const attachment = attachments[0];
    if (!isRecord(attachment)) return fail('INVALID_ATTACHMENT');
    if (Object.keys(attachment).some((key) => !(ATTACHMENT_KEYS as readonly string[]).includes(key))) {
      return fail('INVALID_ATTACHMENT');
    }
    const filename = asString(attachment.filename);
    if (!/^[^\\/\u0000-\u001f\u007f]+$/.test(filename) || filename.includes('..')) {
      return fail('INVALID_ATTACHMENT');
    }
    if (attachment.content_type !== 'application/pdf') return fail('INVALID_ATTACHMENT');

    const decoded = decodeBase64(attachment.base64, loadContract().limits.max_attachment_bytes);
    if (!decoded.ok) return fail(decoded.code);
    const checked = validateAttachment({ filename, content_type: attachment.content_type, bytes: decoded.bytes.length });
    if (!checked.ok) {
      return fail(checked.errors.some((e) => e.code === 'oversize_attachment') ? 'OVERSIZE_ATTACHMENT' : 'INVALID_ATTACHMENT');
    }
    const extracted = extractPdf(decoded.bytes);
    if (!extracted.ok) return fail(extracted.code);
    pdfText = extracted.text;
    safeName = filename;
    attachmentBytes = decoded.bytes;
  }

  const bodyRules = extractWithRules({ source: 'email', service_type: 'general_enquiry', message: bodyText });
  let serviceType = bodyRules.extraction.service_type;
  let urgency = bodyRules.extraction.urgency;
  if (pdfText) {
    // The attachment is the authoritative request text when it carries one.
    const pdfRules = extractWithRules({ source: 'email', service_type: 'general_enquiry', message: pdfText });
    if (pdfRules.extraction.service_type !== 'general_enquiry') serviceType = pdfRules.extraction.service_type;
    if (pdfRules.extraction.urgency === 'high' || urgency === 'high') urgency = 'high';
    else urgency = pdfRules.extraction.urgency;
  }

  const envelope = {
    event_id: email.event_id,
    event_type: 'intake.received',
    schema_version: loadContract().version,
    occurred_at: email.occurred_at,
    correlation_id: email.correlation_id,
    idempotency_key: email.idempotency_key,
    producer: 'email-adapter',
    payload: {
      name: email.name.trim(),
      email: email.email.trim(),
      phone: email.phone.trim(),
      source: 'email',
      service_type: serviceType,
      message: bodyText,
      consent: email.consent,
      urgency,
    },
  };

  const checked = validateEnvelope(envelope);
  if (!checked.ok) return fail('INVALID_ENVELOPE');

  const hash = createHash('sha256')
    .update(rawBody)
    .update('\0')
    .update(attachmentBytes ?? Buffer.alloc(0))
    .digest('hex');

  return {
    ok: true,
    code: 'OK',
    envelope,
    provenance: {
      body_type: bodyType,
      name: safeName || `body.${bodyType === 'html' ? 'html' : 'txt'}`,
      hash,
      source: 'email',
    },
  };
}
