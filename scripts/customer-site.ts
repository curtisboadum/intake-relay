#!/usr/bin/env node
// Customer-only website launcher for the private single-business Intake Relay.
// It loads admin-owned private settings, starts the loopback-only site and
// bridges submissions to the signed relay connector. No browser is opened and
// no SMTP or live path is ever selected here.
import { isAbsolute } from 'node:path';
import { submitEnquiry, WebsiteAdapterError } from '../src/adapters/website.ts';
import { loadCustomerSiteSettings } from '../src/business-runtime.ts';
import { startCustomerSite } from '../src/customer-site.ts';

const SITE_PORT = 15864;
const RELAY_PORT = 15861;
const CLOSE_TIMEOUT_MS = 5_000;

// The browser is untrusted: only a public .test address may reach the relay.
function requirePublicTestEmail(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 254) {
    throw new WebsiteAdapterError('VALIDATION_FAILED');
  }
  const at = value.lastIndexOf('@');
  const domain = at > 0 ? value.slice(at + 1).toLowerCase() : '';
  if (!domain.endsWith('.test')) throw new WebsiteAdapterError('VALIDATION_FAILED');
  return value;
}

async function main(argv: readonly string[]): Promise<void> {
  const directory = argv[0];
  if (argv.length !== 1 || typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new Error('INVALID_ARGUMENTS');
  }

  const { brand, secret } = loadCustomerSiteSettings(directory);
  const site = await startCustomerSite({
    port: SITE_PORT,
    brand,
    submit: async (requestId, payload) => {
      const email = requirePublicTestEmail(payload?.email);
      return submitEnquiry({ secret, port: RELAY_PORT }, requestId, {
        ...payload,
        email,
        source: 'website_form',
      });
    },
  });

  // Bounded cleanup: a stuck close cannot keep the process alive forever.
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const timer = setTimeout(() => process.exit(1), CLOSE_TIMEOUT_MS);
      timer.unref();
      try {
        await site.close();
      } finally {
        clearTimeout(timer);
      }
    })();
    return stopping;
  };
  process.once('SIGINT', () => {
    void stop();
  });
  process.once('SIGTERM', () => {
    void stop();
  });

  process.stdout.write(`${JSON.stringify({ ready: true, url: site.url })}\n`);
}

main(process.argv.slice(2)).catch(() => {
  // A stable code only: no path, key or exception text reaches the terminal.
  process.stderr.write(`${JSON.stringify({ error: 'CUSTOMER_SITE_FAILED' })}\n`);
  process.exitCode = 1;
});
