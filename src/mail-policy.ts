// Pure mail-domain policy shared by the intake gate, the private business
// configuration (src/business-runtime.ts) and the SMTP adapter. One list, so
// every gate agrees on what can never be a real recipient.
const RESERVED_SUFFIXES = ['.test', '.localhost', '.local', '.internal', '.invalid', '.example'];
const RESERVED_NAMES = new Set(['test', 'localhost', 'local', 'internal', 'invalid', 'example']);

export function isReservedMailDomain(domain: string): boolean {
  const name = domain.toLowerCase();
  if (RESERVED_NAMES.has(name)) return true;
  if (/^[0-9.]+$/.test(name)) return true;
  return RESERVED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function isReservedMailbox(mailbox: string): boolean {
  const at = mailbox.lastIndexOf('@');
  return at >= 0 && isReservedMailDomain(mailbox.slice(at + 1));
}
