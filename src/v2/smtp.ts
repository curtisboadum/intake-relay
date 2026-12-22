// Staging SMTP bridge for the v2 delivery ledger. It reuses the reviewed v1
// submit_mail.py adapter and adds a strict single-test-recipient allowlist.
import { createSmtpTransport, isSmtpHostAllowed } from '../adapters/smtp.ts';
import type { DeliveryTransport, DeliveryTransportResult } from './domain.ts';

export interface V2SmtpOptions {
  host: string;
  from: string;
  username: string;
  password: string;
  testRecipient: string;
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function mapSmtpOutcome(value: string): DeliveryTransportResult {
  if (value === 'success') return { outcome: 'accepted' };
  if (value === 'timeout') return { outcome: 'timeout' };
  if (value === 'retryable') return { outcome: 'retryable' };
  return { outcome: 'fatal' };
}

export function createV2SmtpTransport(options: V2SmtpOptions): DeliveryTransport {
  if (!options || !isSmtpHostAllowed(options.host)) throw new Error('staging SMTP host is not allowed');
  if (!EMAIL.test(options.from) || !EMAIL.test(options.testRecipient)) throw new Error('staging SMTP addresses are invalid');
  if (!options.username || !options.password) throw new Error('staging SMTP credentials are required');
  return (message) => {
    // The recipient was already forced by the business delivery override. Check
    // again immediately before crossing the network boundary.
    if (message.recipient !== options.testRecipient) return { outcome: 'fatal' };
    const adapter = createSmtpTransport({
      mode: 'smtp', host: options.host, port: 465, from: options.from,
      subject: message.subject, recipient: () => options.testRecipient,
      username: options.username, password: options.password,
    });
    const outcome = adapter({
      outbox_id: message.deliveryId, intake_id: message.deliveryId, destination: 'smtp',
      mode: 'smtp', payload: { reply: message.body },
    });
    return mapSmtpOutcome(outcome);
  };
}
