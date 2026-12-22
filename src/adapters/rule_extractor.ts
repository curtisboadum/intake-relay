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

// Promotional wording is checked over the whole enquiry before any other class.
const SPAM_POLICIES: ReadonlyArray<RegExp> = [
  /\b(winner|prize|lottery|crypto|cryptocurrency|free money|click here|investment)\b/i,
  /\b(?:quick\s+riches|guaranteed\s+profits?|token\s+sale)\b/i,
  /\b(?:multiply|double|grow|boost)\s+(?:your\s+)?(?:savings|money|income|wealth|returns?)\b/i,
  /\b(?:special|exclusive|digital)\s+(?:token|coin)s?\b/i,
  /\b(?:buy|buying|purchase|purchasing|claim|invest(?:ing)?\s+in)\s+(?:our|this|these)\s+(?:special\s+|exclusive\s+|new\s+)?(?:token|coin)s?\b/i,
];

const INVOICE_WORDING = /\b(invoice|billing|bill|payment|receipt|charges?|refund|overcharg\w*)\b/i;
const QUOTE_WORDING = /\b(quote|quotation|estimate|pricing?|cost|price|fees?)\b/i;
const SUPPORT_WORDING = /\b(broken|leak(?:ing)?|urgent|emergency|help|repair|fix|not working|stopped working|fault|issue|problem)\b/i;
const PARTNER_WORDING = /\b(partner(?:ship)?|collaborat\w*|reseller|affiliate|referral)\b/i;

const DIRECT_RULES: ReadonlyArray<readonly [Classification, RegExp]> = [
  ['INVOICE_QUERY', INVOICE_WORDING],
  ['QUOTE_REQUEST', QUOTE_WORDING],
  ['SUPPORT', SUPPORT_WORDING],
  ['PARTNER', PARTNER_WORDING],
];

const ENQUIRY_HINT = /\b(plumber|plumbing|boiler|heating|water|radiator|install|fit|service|appointment|slot|available|visit|maintenance|enquir\w*|inquiry|question)\b/i;

function isSpam(text: string): boolean {
  return SPAM_POLICIES.some((pattern) => pattern.test(text));
}

// One deterministic pricing policy for both the intent label and the approval
// gate. A message is read clause by clause: money already owed or paid in one
// clause never cancels a forward-looking price question in another, and a
// forward-looking question never turns a pure historical bill into a quote.
export interface PricingIntent {
  prospective: boolean;
  retrospective: boolean;
}

const CLAUSE_BOUNDARY = /[.!?;\n]+|,|\b(?:and|but|so|then)\b/i;

const BILLING_NOUN =
  /\b(?:invoices?|billing|bills?|receipts?|payments?|refunds?|statements?|debits?|transactions?|balance|overcharg\w*|credit\s+notes?)\b/i;

// Money already moved. Bare "was" is deliberately absent: "I was wondering
// how much a boiler swap costs" is still a forward price question.
const PAST_BILLING =
  /\b(?:paid|charged|billed|debited|refunded|queried|disputed|disputing|overcharged)\b|\bdid\b[^.!?;]{0,30}\b(?:pay|charge|cost|bill|debit)\b|\b(?:have|has|had)\b[^.!?;]{0,30}\b(?:paid|charged|billed)\b/i;

// A clause that mentions a past bill can still carry a new request. These are
// explicit forward frames, not case-by-case phrases.
const FORWARD_PRICE_FRAME =
  /\b(?:would|will|going\s+to|from\s+now\s+on|future|next\s+time|upcoming)\b|\b(?:current|right\s+now)\b[^.!?;]{0,20}\b(?:rate|rates|charge|charges|price|prices|fee|fees|pricing|cost|costs)\b|\b(?:quote|quotation|estimate)\b|\b(?:can|could)\s+i\s+get\b|\bwhat\s+(?:is|are)\s+your\b/i;

// Transparent classes of price wording, singular and plural. A bare "charges"
// with no question or request frame is not a price cue: "check the charges on
// my invoice" is still billing.
const PRICE_CUES: ReadonlyArray<RegExp> = [
  /\b(?:quote|quotation|estimate)\b/i,
  /\bhow\s+(?:much|dear)\b/i,
  /\b(?:pricing|price\s*list)\b/i,
  /\bwhat\b[^.!?;]{0,50}\b(?:charg(?:e|es|ed)|costs?|prices?|fees?|rates?)\b/i,
  /\b(?:what|how\s+much)\b[^.!?;]{0,60}\bset\s+(?:me|us|you|him|her|them|a\s+\w+|an\s+\w+|the\s+\w+)\s+back\b/i,
  /\b(?:would|will|do|does|can|could)\b[^.!?;]{0,50}\b(?:charge|cost|price|fee|rate)s?\b/i,
  /\b(?:going|current|typical|standard|hourly|daily)\s+(?:rate|rates|charge|charges|fee|fees|price|prices)\b/i,
  /\b(?:service|call[\s-]?out)\s+charges?\b/i,
  /\bcall[\s-]?out\s+(?:charge|charges|fee|fees|rate|rates|cost|costs|price|prices)\b/i,
  /\byour\s+(?:(?:current|standard|usual|normal|call[\s-]?out|hourly|service)\s+)*(?:rates?|pricing|prices?|fees?|charges?)\b/i,
  /\b(?:charge|charges|fees?|costs?|prices?|rates?)\s+(?:for|of)\b/i,
  /\brough\s+(?:idea|estimate|figure|number|guide)\b/i,
  /\b(?:ballpark|rough\s+figure)\b/i,
  // A question about what to budget or put aside for work is a price request.
  // The trailing frame keeps stated, limited, spent or already-billed budgets
  // out: those never ask what new work should cost.
  /\b(?:what|how\s+much)\b[^.!?;]{0,60}\b(?:budget|put\s+aside|set\s+aside)\b[^.!?;]{0,20}\b(?:for|on|to|this|that|would|should|need|allow)\b/i,
];

function clausePricingIntent(clause: string): PricingIntent {
  const retrospective = BILLING_NOUN.test(clause) || PAST_BILLING.test(clause);
  const priceCue = PRICE_CUES.some((pattern) => pattern.test(clause));
  const forwardFrame = FORWARD_PRICE_FRAME.test(clause);
  return { prospective: priceCue && (!retrospective || forwardFrame), retrospective };
}

export function pricingIntent(message: string): PricingIntent {
  const intent: PricingIntent = { prospective: false, retrospective: false };
  for (const clause of message.split(CLAUSE_BOUNDARY)) {
    const part = clausePricingIntent(clause);
    intent.prospective = intent.prospective || part.prospective;
    intent.retrospective = intent.retrospective || part.retrospective;
  }
  return intent;
}

function indirectIntent(text: string): Classification | undefined {
  if (/\b(?:still\s+dripping|dripping\s+again|needs\s+another\s+visit|still\s+faulty|stopped\s+again)\b/i.test(text)) {
    return 'SUPPORT';
  }
  if (/\bwork\s+together\b|\bexchange\s+referrals?\b|\bteam\s+up\b|\brecommend\s+me\s+(?:for|to|as)\b|\brefer\s+me\b|\b(?:send|pass|forward)\b.{0,30}\b(?:work|jobs?|enquir\w*)\b.{0,20}\bmy\s+way\b/i.test(text)) {
    return 'PARTNER';
  }
  if (/\b(?:do|does)\s+(?:you|your\s+(?:team|company|firm))\s+cover\b|\b(?:cover|serve|service)\s+(?:the\s+)?(?:area|region)\b|\b(?:accept(?:ing)?|taking\s+on)\s+new\s+(?:\w+\s+){0,2}(?:customers?|clients?)\b|\bnew\s+customers?\b|\bservices\s+available\b/i.test(text)) {
    return 'NEW_ENQUIRY';
  }
  return undefined;
}

export function classifyEnquiry(payload: Record<string, any>): Classification {
  const message = asString(payload.message);
  const text = `${asString(payload.service_type)} ${message}`;
  if (isSpam(text)) return 'SPAM';
  const pricing = pricingIntent(message);
  if (pricing.retrospective) return 'INVOICE_QUERY';
  if (pricing.prospective) return 'QUOTE_REQUEST';
  for (const [label, pattern] of DIRECT_RULES) if (pattern.test(text)) return label;
  // An explicit quote service with an attachment reference is a quote even
  // when the body has no quote wording. SPAM above always wins.
  const inferred = inferServiceType(payload);
  if (/\b(attach(?:ed|ment)?|document|pdf)\b/i.test(message) && /quote|quotation|estimate/i.test(inferred)) {
    return 'QUOTE_REQUEST';
  }
  const cue = indirectIntent(message);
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
