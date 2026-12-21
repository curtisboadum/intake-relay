// Reusable Intake Relay contract validator. Node built-ins only.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ValidationError { code: string; path: string; }
export interface ValidationResult { ok: boolean; errors: ValidationError[]; }

const CONTRACT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '01_contract', 'intake.state.json');
const result = (errors: ValidationError[]): ValidationResult => ({ ok: errors.length === 0, errors });
const err = (code: string, path: string): ValidationError => ({ code, path });
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim() !== '';
const matches = (pattern: string, v: unknown) => typeof v === 'string' && new RegExp(pattern).test(v);
const isTimestamp = (v: unknown, contract: any) => {
  if (!matches(contract.envelope_policy.timestamp_pattern, v)) return false;
  const input = v as string;
  const expected = input.includes('.') ? input : input.replace(/Z$/, '.000Z');
  const parsed = new Date(input);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === expected;
};

export function loadContract(path = CONTRACT_PATH): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function requireFields(obj: Record<string, any>, fields: string[], base: string, errors: ValidationError[]) {
  for (const f of fields) if (!(f in obj)) errors.push(err('missing_field', `${base}.${f}`));
}

export function validateEnvelope(input: unknown, contract = loadContract()): ValidationResult {
  const errors: ValidationError[] = [];
  if (!isObject(input)) return result([err('invalid_type', '$')]);
  requireFields(input, contract.required_fields.envelope, '$', errors);
  for (const k of Object.keys(input)) if (!contract.required_fields.envelope.includes(k)) errors.push(err('extra_field', `$.${k}`));
  for (const k of ['event_id', 'correlation_id', 'idempotency_key', 'producer']) if (k in input && !nonEmpty(input[k])) errors.push(err('invalid_value', `$.${k}`));
  if (!contract.envelope_policy.accepted_event_types.includes(input.event_type)) errors.push(err('invalid_event_type', '$.event_type'));
  if (input.schema_version !== contract.version) errors.push(err('invalid_schema_version', '$.schema_version'));
  if (!isTimestamp(input.occurred_at, contract)) errors.push(err('invalid_timestamp', '$.occurred_at'));

  const p = input.payload;
  if (!isObject(p)) { errors.push(err('invalid_type', '$.payload')); return result(errors); }
  requireFields(p, contract.required_fields.lead, '$.payload', errors);
  const allowed = [...contract.required_fields.lead, ...(contract.optional_fields?.lead ?? [])];
  for (const k of Object.keys(p)) if (!allowed.includes(k)) errors.push(err('extra_field', `$.payload.${k}`));
  for (const k of ['name', 'service_type']) if (k in p && !nonEmpty(p[k])) errors.push(err('invalid_value', `$.payload.${k}`));
  for (const k of contract.optional_fields?.lead ?? []) if (k in p && !nonEmpty(p[k])) errors.push(err('invalid_value', `$.payload.${k}`));
  if (!nonEmpty(p.message)) errors.push(err('invalid_value', '$.payload.message'));
  else if ((p.message as string).length > contract.limits.max_message_chars) errors.push(err('oversize_message', '$.payload.message'));
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > contract.limits.max_payload_bytes) errors.push(err('oversize_payload', '$.payload'));
  if (!contract.allowed_sources.includes(p.source)) errors.push(err('invalid_source', '$.payload.source'));
  if (p.consent !== true) errors.push(err('missing_consent', '$.payload.consent'));

  const hasEmail = p.email !== undefined && p.email !== '';
  const hasPhone = p.phone !== undefined && p.phone !== '';
  if (!hasEmail && !hasPhone) errors.push(err('missing_contact', '$.payload'));
  if (hasEmail && !matches(contract.contact_policy.formats.email, typeof p.email === 'string' ? p.email.trim() : p.email)) errors.push(err('invalid_email', '$.payload.email'));
  if (hasPhone && !matches(contract.contact_policy.formats.phone, typeof p.phone === 'string' ? p.phone.trim() : p.phone)) errors.push(err('invalid_phone', '$.payload.phone'));
  return result(errors);
}

export function validateIdempotency(input: unknown): ValidationResult {
  if (!Array.isArray(input) || input.length === 0) return result([err('invalid_type', '$')]);
  const errors: ValidationError[] = [];
  const seen = new Set<string>();
  input.forEach((entry, i) => {
    const key = isObject(entry) ? entry.idempotency_key : undefined;
    if (!nonEmpty(key)) errors.push(err('missing_field', `$[${i}].idempotency_key`));
    else if (seen.has(key)) errors.push(err('duplicate_key', `$[${i}].idempotency_key`));
    else seen.add(key);
  });
  return result(errors);
}

export function validateModelOutput(raw: unknown, contract = loadContract()): ValidationResult {
  if (typeof raw !== 'string') return result([err('invalid_type', '$')]);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return result([err('invalid_model_json', '$')]); }
  if (!isObject(parsed)) return result([err('invalid_type', '$')]);
  const errors: ValidationError[] = [];
  requireFields(parsed, contract.required_fields.extraction, '$', errors);
  for (const k of Object.keys(parsed)) if (!contract.required_fields.extraction.includes(k)) errors.push(err('extra_field', `$.${k}`));
  for (const k of ['service_type', 'urgency', 'summary']) if (k in parsed && !nonEmpty(parsed[k])) errors.push(err('invalid_value', `$.${k}`));
  if ('location' in parsed) {
    const nullable = (contract.nullable_fields?.extraction ?? []).includes('location');
    if (parsed.location === null ? !nullable : !nonEmpty(parsed.location)) errors.push(err('invalid_location', '$.location'));
  }
  if (typeof parsed.confidence !== 'number' || parsed.confidence < 0 || parsed.confidence > 1) errors.push(err('invalid_confidence', '$.confidence'));
  if (!contract.model_modes.includes(parsed.model_mode)) errors.push(err('invalid_model_mode', '$.model_mode'));
  return result(errors);
}

export function validateApproval(approval: unknown, contract = loadContract(), now = new Date().toISOString()): ValidationResult {
  if (!isObject(approval)) return result([err('invalid_type', '$')]);
  const errors: ValidationError[] = [];
  requireFields(approval, contract.required_fields.approval, '$', errors);
  for (const k of Object.keys(approval)) if (!contract.required_fields.approval.includes(k)) errors.push(err('extra_field', `$.${k}`));
  for (const k of ['approval_id', 'intake_id']) if (k in approval && !nonEmpty(approval[k])) errors.push(err('invalid_value', `$.${k}`));
  if (!matches(contract.approval_policy.token_hash_pattern, approval.token_hash)) errors.push(err('invalid_token_hash', '$.token_hash'));
  if (!contract.approval_policy.decisions.includes(approval.decision)) errors.push(err('invalid_decision', '$.decision'));
  if (!isTimestamp(approval.expires_at, contract)) errors.push(err('invalid_expiry', '$.expires_at'));
  else if (Date.parse(approval.expires_at) <= Date.parse(now)) errors.push(err('expired_token', '$.expires_at'));
  return result(errors);
}

export function validateTransition(transition: unknown, contract = loadContract()): ValidationResult {
  if (!isObject(transition)) return result([err('invalid_type', '$')]);
  const declared = contract.transitions.find((t: any) => t.from === transition.from && t.to === transition.to && t.event === transition.event);
  if (!declared) return result([err('stale_transition', '$.transition')]);
  const errors: ValidationError[] = [];
  for (const [guard, expected] of Object.entries(declared.guards ?? {})) {
    if (!(guard in transition)) errors.push(err('guard_required', `$.${guard}`));
    else if (transition[guard] !== expected) errors.push(err('guard_failed', `$.${guard}`));
  }
  for (const key of declared.requires_evidence ?? []) {
    if (!isObject(transition.evidence) || transition.evidence[key] !== true) errors.push(err('evidence_required', `$.evidence.${key}`));
  }
  for (const key of declared.forbid_evidence ?? []) {
    if (isObject(transition.evidence) && transition.evidence[key] === true) errors.push(err('evidence_conflict', `$.evidence.${key}`));
  }
  if (declared.reason_required && !nonEmpty(transition.reason)) errors.push(err('reason_required', '$.reason'));
  return result(errors);
}

export function validateAttachment(attachment: unknown, contract = loadContract()): ValidationResult {
  if (!isObject(attachment)) return result([err('invalid_type', '$')]);
  const errors: ValidationError[] = [];
  for (const k of ['filename', 'content_type', 'bytes']) if (!(k in attachment)) errors.push(err('missing_field', `$.${k}`));
  if (typeof attachment.filename !== 'string' || !/^[^\\/]+$/.test(attachment.filename) || attachment.filename.includes('..')) errors.push(err('invalid_filename', '$.filename'));
  if (!contract.allowed_attachment_types.includes(attachment.content_type)) errors.push(err('invalid_attachment_type', '$.content_type'));
  if (!Number.isInteger(attachment.bytes) || attachment.bytes < 0) errors.push(err('invalid_size', '$.bytes'));
  else if (attachment.bytes > contract.limits.max_attachment_bytes) errors.push(err('oversize_attachment', '$.bytes'));
  return result(errors);
}
