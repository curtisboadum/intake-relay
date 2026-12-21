import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

export interface SignedPost {
  timestamp: number;
  nonce: string;
  body: string;
  signature: string;
}

function calculateSignature(secret: Buffer, timestamp: number, nonce: string, body: string): string {
  const message = `${timestamp}.${nonce}.${body}`;
  const hmac = createHmac('sha256', secret);
  hmac.update(message, 'utf8');
  return hmac.digest('hex').toLowerCase();
}

export function signPost(body: string, secret: Buffer, nowMs: number): SignedPost {
  if (typeof body !== 'string') {
    throw new TypeError('Invalid body');
  }
  if (!Buffer.isBuffer(secret)) {
    throw new TypeError('Invalid secret type');
  }
  if (secret.length < 32) {
    throw new TypeError('Secret must be at least 32 bytes');
  }
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new TypeError('Invalid timestamp');
  }
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes === 0 || bodyBytes > 65536) {
    throw new TypeError('Body length out of range');
  }
  const nonceBytes = randomBytes(16);
  const nonce = nonceBytes.toString('hex').toLowerCase();
  const signature = calculateSignature(secret, nowMs, nonce, body);
  return {
    timestamp: nowMs,
    nonce,
    body,
    signature,
  };
}

export function verifyPost(input: unknown, secret: Buffer, nowMs: number, seen: Set<string>): boolean {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return false;
  if (!Buffer.isBuffer(secret) || secret.length < 32 || !(seen instanceof Set)) return false;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const { timestamp, nonce, body, signature } = input as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length !== 4) {
    return false;
  }
  const requiredKeys = ['timestamp', 'nonce', 'body', 'signature'];
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) {
      return false;
    }
  }
  if (typeof timestamp !== 'number') {
    return false;
  }
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return false;
  }
  if (typeof nonce !== 'string') {
    return false;
  }
  if (!/^[a-f0-9]{32}$/.test(nonce)) {
    return false;
  }
  if (nonce !== nonce.toLowerCase()) {
    return false;
  }
  if (typeof body !== 'string') {
    return false;
  }
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes === 0 || bodyBytes > 65536) {
    return false;
  }
  if (typeof signature !== 'string') {
    return false;
  }
  if (!/^[a-f0-9]{64}$/.test(signature)) {
    return false;
  }
  if (signature !== signature.toLowerCase()) {
    return false;
  }

  const expectedSignature = calculateSignature(secret, timestamp, nonce, body);
  if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSignature, 'hex'))) {
    return false;
  }

  const timeDiff = Math.abs(nowMs - timestamp);
  if (timeDiff > 300000) {
    return false;
  }

  if (seen.has(nonce)) {
    return false;
  }

  seen.add(nonce);
  return true;
}
