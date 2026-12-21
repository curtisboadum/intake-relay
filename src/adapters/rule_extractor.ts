// Deterministic, offline extraction and intent classification. No network.
export const CLASSIFICATIONS = [
  'NEW_ENQUIRY',
  'QUOTE_REQUEST',
  'SUPPORT',
  'INVOICE_QUERY',
  'PARTNER',
  'SPAM',
  'OTHER',
] as const;

export type Classification = (typeof CLASSIFICATIONS)[number];
export type ModelMode = 'ollama' | 'rules' | 'fallback';

export interface Extraction {
  service_type: string;
  urgency: string;
  location: string | null;
  summary: string;
  confidence: number;
  model_mode: ModelMode;
}

export interface RulesResult {
  extraction: Extraction;
  classification: Classification;
  source: string;
}

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

function clean(value: unknown, max: number): string {
  return asString(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /\+?[0-9][0-9 ()-]{6,}[0-9]/g;

export function redactContacts(value: unknown): string {
  return asString(value).replace(EMAIL, '[redacted-email]').replace(PHONE, '[redacted-phone]');
}

const SERVICE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bwater heater\b/i, 'water_heater_quote'],
  [/\b(blocked|blockage|drain|sewage|toilet)\b/i, 'drain_unblocking'],
  [/\bboiler\b/i, 'boiler_repair'],
  [/\b(heating|radiator)\b/i, 'heating_repair'],
  [/\b(leak|leaking)\b/i, 'leak_repair'],
];

function inferServiceType(payload: Record<string, any>): string {
  const explicit = clean(payload.service_type, 64);
  const generic = !explicit || /^(general_enquiry|other|unknown)$/i.test(explicit);
  if (!generic) return explicit.replace(/[^A-Za-z0-9_. -]/g, '').trim() || 'general_enquiry';
  const text = asString(payload.message);
  for (const [pattern, hint] of SERVICE_HINTS) if (pattern.test(text)) return hint;
  return explicit || 'general_enquiry';
}

function inferUrgency(payload: Record<string, any>): string {
  const explicit = clean(payload.urgency, 20).toLowerCase();
  if (explicit) return explicit;
  return /\b(emergency|urgent|asap|immediately)\b/i.test(asString(payload.message)) ? 'high' : 'normal';
}

const TOWN_POSTCODE = /\b([A-Z][A-Za-z]+(?:\s[A-Z][A-Za-z]+)?)[,\s]+([A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\b/i;
const POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/i;

function inferLocation(message: string): string | null {
  const town = message.match(TOWN_POSTCODE);
  if (town) return clean(`${town[1]} ${town[2].toUpperCase()}`, 120);
  const postcode = message.match(POSTCODE);
  return postcode ? clean(postcode[0].toUpperCase(), 120) : null;
}

const INTENT_RULES: ReadonlyArray<readonly [Classification, RegExp]> = [
  ['SPAM', /\b(winner|prize|lottery|crypto|cryptocurrency|free money|click here|investment)\b/i],
  ['INVOICE_QUERY', /\b(invoice|billing|bill|payment|receipt|charges?)\b/i],
  ['QUOTE_REQUEST', /\b(quote|quotation|estimate|pricing?|cost)\b/i],
  ['SUPPORT', /\b(broken|leak(?:ing)?|urgent|emergency|help|repair|fix|not working|stopped working|fault|issue|problem)\b/i],
  ['PARTNER', /\b(partner(?:ship)?|collaborat\w*|reseller|affiliate|referral)\b/i],
];

const ENQUIRY_HINT = /\b(plumber|plumbing|boiler|heating|water|radiator|install|fit|service|appointment|slot|available|visit|maintenance|enquir\w*|inquiry|question)\b/i;

function indirectIntent(text: string): Classification | undefined {
    const lower = text.toLowerCase();
    if (/token\s+sale|quick\s+riches|guaranteed\s+profits/i.test(lower)) return 'SPAM';
    if (/double\s+debit|paid\s+twice|statement\s+error|duplicate\s+payment/i.test(lower)) return 'INVOICE_QUERY';
    if (/how\s+much|how\s+dear|what\s+do\s+you\s+charge|rough\s+figure|ballpark/i.test(lower)) return 'QUOTE_REQUEST';
    if (/still\s+dripping|dripping\s+again|needs\s+another\s+visit|still\s+faulty|stopped\s+again/i.test(lower)) return 'SUPPORT';
    if (/work\s+together|exchange\s+referrals|team\s+up/i.test(lower)) return 'PARTNER';
    if (/do\s+you\s+cover|new\s+customers|taking\s+on\s+new\s+clients|services\s+available/i.test(lower)) return 'NEW_ENQUIRY';
    return undefined;
}

export function classifyEnquiry(payload: Record<string, any>): Classification {
  const message = asString(payload.message);
  const text = `${asString(payload.service_type)} ${message}`;
  if (INTENT_RULES[0][1].test(text)) return 'SPAM';
  const cue = indirectIntent(message);
  if (cue === 'SPAM' || cue === 'INVOICE_QUERY' || cue === 'QUOTE_REQUEST') return cue;
  for (const [label, pattern] of INTENT_RULES) if (pattern.test(text)) return label;
  // An explicit quote service with an attachment reference is a quote even
  // when the body has no quote wording. SPAM above always wins.
  const inferred = inferServiceType(payload);
  if (/\b(attach(?:ed|ment)?|document|pdf)\b/i.test(message) && /quote|quotation|estimate/i.test(inferred)) {
    return 'QUOTE_REQUEST';
  }
  if (cue !== undefined) return cue;
  return ENQUIRY_HINT.test(text) ? 'NEW_ENQUIRY' : 'OTHER';
}

export function extractWithRules(payload: Record<string, any>): RulesResult {
  const message = asString(payload.message);
  const service_type = inferServiceType(payload);
  const urgency = inferUrgency(payload);
  const location = inferLocation(message);
  const summary = clean(redactContacts(message), 160) || `${service_type} enquiry`;
  const confidence = Math.min(0.9, 0.55 + (location ? 0.1 : 0) + (urgency === 'high' ? 0.1 : 0));
  return {
    extraction: { service_type, urgency, location, summary, confidence, model_mode: 'rules' },
    classification: classifyEnquiry(payload),
    source: clean(payload.source, 32) || 'unknown',
  };
}
