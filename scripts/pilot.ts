#!/usr/bin/env node
// Intake Relay v2 local pilot CLI. Commands never accept passwords or secrets
// as arguments. Workspace files are private to the current user.
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openPilotDatabase, createPilotService, migrateV1Database,
} from '../src/v2/domain.ts';
import { hashPassword, createStaffAuth, ensureAuthTables } from '../src/v2/auth.ts';
import { startPilotServer } from '../src/v2/server.ts';
import {
  initPilotWorkspace, loadPilotWorkspace, type WorkspaceMode,
} from '../src/v2/workspace.ts';
import {
  encryptBackup, restoreBackup, parseBackupKey, runRetention,
} from '../src/v2/operations.ts';
import { createV2SmtpTransport } from '../src/v2/smtp.ts';

function usage(): never {
  console.error(`Usage:
  pilot.ts init ABS_DIR [PROFILE_JSON] [--mode local-capture|staging]
  pilot.ts hash-password                 (reads one password from stdin)
  pilot.ts serve ABS_DIR [--mode local-capture|staging] [--port N] [--host 127.0.0.1] [--env FILE]
  pilot.ts migrate-v1 ABS_DIR --apply
  pilot.ts stats ABS_DIR
  pilot.ts backup ABS_DIR --out ABS_FILE --env ENV_FILE
  pilot.ts restore ABS_FILE --out NEW_DB --env ENV_FILE
  pilot.ts retention ABS_DIR [--apply] [--closed-days N] [--rejected-days N]

Secrets are read only from the environment or a mode-0600 env file. Never pass them as arguments.`);
  process.exit(2);
}

function absArg(value: string | undefined): string {
  if (!value || !isAbsolute(value)) usage();
  return resolve(value);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function loadEnv(path: string | undefined): void {
  if (!path) return;
  if (!isAbsolute(path)) usage();
  if (!existsSync(path)) throw new Error('env file does not exist');
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) throw new Error('env file must not be readable by other users (chmod 600)');
  process.loadEnvFile(path);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'init') {
    const dir = absArg(args[0]);
    const positional = args.slice(1).filter((value, index) => !value.startsWith('--') && args[args.indexOf(value) - 1] !== '--mode');
    const profile = resolve(positional[0] ?? 'config/pilot-alder-pine.json');
    const mode = (option(args, '--mode') ?? 'local-capture') as WorkspaceMode;
    const workspace = initPilotWorkspace(dir, profile, mode);
    console.log(JSON.stringify({ ok: true, workspace: workspace.dir, mode: workspace.mode, business: workspace.business.name }));
    return;
  }
  if (command === 'hash-password') {
    const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    process.stdout.write(hashPassword(password) + '\n');
    return;
  }
  if (command === 'migrate-v1') {
    const dir = absArg(args[0]);
    if (!args.includes('--apply')) throw new Error('migration requires --apply after making a private backup');
    const workspace = loadPilotWorkspace(dir);
    const db = openPilotDatabase(workspace.dbPath);
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = join(workspace.dir, `pre-v2-migration-${stamp}.sqlite`);
      const escaped = backup.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      chmodSync(backup, 0o600);
      const report = migrateV1Database(db);
      console.log(JSON.stringify({ ok: true, backup, ...report }));
    } finally { db.close(); }
    return;
  }
  if (command === 'stats') {
    const workspace = loadPilotWorkspace(absArg(args[0]));
    const db = openPilotDatabase(workspace.dbPath);
    try {
      const service = createPilotService({ db, business: workspace.business, captureDir: join(workspace.dir, 'capture') });
      console.log(JSON.stringify({ workspace: workspace.mode, ...service.stats() }, null, 2));
    } finally { db.close(); }
    return;
  }
  if (command === 'backup') {
    const dir = absArg(args[0]);
    loadEnv(option(args, '--env') ? resolve(option(args, '--env')!) : undefined);
    const out = absArg(option(args, '--out'));
    const key = parseBackupKey(process.env.PILOT_BACKUP_KEY ?? '');
    const workspace = loadPilotWorkspace(dir);
    const db = openPilotDatabase(workspace.dbPath);
    try {
      const result = encryptBackup({ db, outPath: out, key });
      console.log(JSON.stringify({ ok: true, ...result }));
    } finally { db.close(); }
    return;
  }
  if (command === 'restore') {
    const input = absArg(args[0]);
    loadEnv(option(args, '--env') ? resolve(option(args, '--env')!) : undefined);
    const out = absArg(option(args, '--out'));
    const key = parseBackupKey(process.env.PILOT_BACKUP_KEY ?? '');
    const result = restoreBackup({ inPath: input, outPath: out, key });
    console.log(JSON.stringify({ ok: true, restored: out, ...result, workerStarted: false }));
    return;
  }
  if (command === 'retention') {
    const workspace = loadPilotWorkspace(absArg(args[0]));
    const db = openPilotDatabase(workspace.dbPath);
    try {
      const closedDays = Number(option(args, '--closed-days') ?? 365);
      const rejectedDays = Number(option(args, '--rejected-days') ?? 180);
      const result = runRetention(db, {
        apply: args.includes('--apply'), closedDays, rejectedDays, captureDir: join(workspace.dir, 'capture'),
      });
      console.log(JSON.stringify({ ok: true, ...result }));
    } finally { db.close(); }
    return;
  }
  if (command === 'serve') {
    const dir = absArg(args[0]);
    loadEnv(option(args, '--env') ? resolve(option(args, '--env')!) : undefined);
    const requestedMode = (option(args, '--mode') ?? 'local-capture') as WorkspaceMode;
    const workspace = loadPilotWorkspace(dir, requestedMode);
    const passwordHash = process.env.PILOT_STAFF_PASSWORD_HASH ?? '';
    if (!passwordHash) throw new Error('PILOT_STAFF_PASSWORD_HASH is required; there is no anonymous staff inbox');
    const staging = workspace.mode === 'staging';
    let business = workspace.business;
    let transport: any;
    let publicUrl = '';
    if (staging) {
      if (process.env.PILOT_ALLOW_LIVE_SEND !== '1') throw new Error('staging requires PILOT_ALLOW_LIVE_SEND=1');
      if (!/^https:\/\//.test(process.env.PILOT_PUBLIC_URL ?? '') && process.env.PILOT_TUNNEL !== '1') {
        throw new Error('staging requires an HTTPS PILOT_PUBLIC_URL or PILOT_TUNNEL=1');
      }
      publicUrl = process.env.PILOT_PUBLIC_URL ?? '';
      const recipient = process.env.PILOT_DELIVERY_TEST_RECIPIENT ?? '';
      const host = process.env.PILOT_SMTP_HOST ?? '';
      const from = process.env.PILOT_SMTP_FROM ?? '';
      const username = process.env.PILOT_SMTP_USER ?? '';
      const smtpPassword = process.env.PILOT_SMTP_PASS ?? '';
      if (!recipient || !host || !from || !username || !smtpPassword) {
        throw new Error('staging SMTP and test recipient settings are required');
      }
      business = { ...workspace.business, deliveryRecipientOverride: recipient };
      process.env.TEST_MODE = '0';
      process.env.DRY_RUN = '0';
      process.env.ALLOW_LIVE_SEND = '1';
      process.env.SMTP_ALLOWED_HOST = host;
      transport = createV2SmtpTransport({ host, from, username, password: smtpPassword, testRecipient: recipient });
    }
    const db = openPilotDatabase(workspace.dbPath);
    ensureAuthTables(db);
    const auth = createStaffAuth({ db, passwordHash });
    const service = staging
      ? createPilotService({ db, business, transport })
      : createPilotService({ db, business, captureDir: join(workspace.dir, 'capture') });
    const port = Number(option(args, '--port') ?? (staging ? 15871 : 15870));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port invalid');
    const running = await startPilotServer({
      service, auth, business, mode: workspace.mode,
      host: staging ? '127.0.0.1' : (option(args, '--host') ?? '127.0.0.1'), port,
      cookieSecure: staging, trustProxy: staging, acceptTestEmailsOnly: !staging,
      log: (line: string) => console.log(line),
    });
    const timer = setInterval(() => service.runDueDeliveries(), 1000);
    timer.unref();
    console.log(JSON.stringify({ ready: true, mode: workspace.mode, url: publicUrl || running.url, staffUrl: `${publicUrl || running.url}/staff/login` }));
    await new Promise<void>((resolvePromise) => {
      const stop = () => { clearInterval(timer); running.close().then(resolvePromise, resolvePromise); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    db.close();
    return;
  }
  usage();
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'unknown error' }));
  process.exitCode = 1;
});
