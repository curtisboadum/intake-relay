// Reproducible local server used only by tests/browser. Everything it writes
// lives in a fresh OS temporary directory and is removed on shutdown.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  openPilotDatabase, createPilotService, validatePilotBusiness,
} from '../../src/v2/domain.ts';
import { hashPassword, createStaffAuth, ensureAuthTables } from '../../src/v2/auth.ts';
import { startPilotServer } from '../../src/v2/server.ts';
import { readFileSync } from 'node:fs';

const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-browser-'));
const profile = JSON.parse(readFileSync(resolve('config/pilot-alder-pine.json'), 'utf8'));
const business = validatePilotBusiness(profile);
const db = openPilotDatabase(join(dir, 'pilot.sqlite'));
ensureAuthTables(db);
const service = createPilotService({ db, business, captureDir: join(dir, 'capture') });
const auth = createStaffAuth({ db, passwordHash: hashPassword(['browser', 'test', 'access', '2026'].join('-')) });
const running = await startPilotServer({
  service, auth, business, mode: 'local-capture', host: '127.0.0.1',
  port: Number(process.env.PILOT_TEST_PORT ?? 15981), cookieSecure: false, trustProxy: false,
  acceptTestEmailsOnly: true,
});
const timer = setInterval(() => service.runDueDeliveries(), 150);
console.log(JSON.stringify({ ready: true, url: running.url }));
const stop = async () => {
  clearInterval(timer);
  await running.close().catch(() => {});
  db.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
