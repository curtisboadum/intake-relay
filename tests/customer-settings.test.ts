// Specification for the customer-only website settings loader.
// Every fixture is synthetic and lives in an isolated private directory with
// .test addresses only. No live mail flag is ever set and no transport,
// network, database or SMTP file is exercised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCustomerSiteSettings } from '../src/business-runtime.ts';

const PROFILE = {
  id: 'sample-trade',
  name: 'Sample Trade Services',
  from: 'site@example.test',
  subject: 'New website enquiry',
  services: {
    boiler_repair: { label: 'Boiler repair', queue: 'service_queue', review: false },
    quote_request: { label: 'Quote request', queue: 'pricing_queue', review: true },
  },
  dedupeWindowMinutes: 30,
};

const KEYS = {
  secret: 'a'.repeat(64),
  signingKey: 'b'.repeat(64),
  readKey: 'c'.repeat(64),
};

function privateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'intake-customer-'));
  chmodSync(directory, 0o700);
  return directory;
}

function writePrivate(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function settingsDirectory(profile: unknown = PROFILE): string {
  const directory = privateDirectory();
  writePrivate(join(directory, 'profile.json'), profile);
  writePrivate(join(directory, 'keys.json'), KEYS);
  return directory;
}

test('returns only the public brand and the website secret', () => {
  const directory = settingsDirectory();
  try {
    const settings = loadCustomerSiteSettings(directory);

    assert.deepEqual(Object.keys(settings).sort(), ['brand', 'secret']);
    assert.deepEqual(settings.brand, {
      name: 'Sample Trade Services',
      services: [
        { id: 'boiler_repair', label: 'Boiler repair' },
        { id: 'quote_request', label: 'Quote request' },
      ],
    });
    assert.deepEqual(Object.keys(settings.brand).sort(), ['name', 'services']);
    for (const service of settings.brand.services) {
      assert.deepEqual(Object.keys(service).sort(), ['id', 'label']);
    }
    const publicJson = JSON.stringify(settings.brand);
    assert.equal(publicJson.includes('queue'), false);
    assert.equal(publicJson.includes('review'), false);
    assert.equal(publicJson.includes('signing'), false);

    assert.equal(Buffer.isBuffer(settings.secret), true);
    assert.equal(settings.secret.equals(Buffer.from(KEYS.secret, 'hex')), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('refuses smtp.json in the private directory', () => {
  const directory = settingsDirectory();
  try {
    writePrivate(join(directory, 'smtp.json'), {
      host: 'mail.example.test',
      port: 465,
      username: 'synthetic',
      password: 'synthetic',
    });
    assert.throws(() => loadCustomerSiteSettings(directory), /smtp\.json/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('refuses a sender outside .test', () => {
  const directory = settingsDirectory({ ...PROFILE, from: 'site@example.com' });
  try {
    assert.throws(() => loadCustomerSiteSettings(directory), /\.test sender/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('refuses an insecure private directory', () => {
  const directory = settingsDirectory();
  try {
    chmodSync(directory, 0o755);
    assert.throws(() => loadCustomerSiteSettings(directory), /insecure mode/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
