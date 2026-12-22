// Private v2 workspace. The workspace pins its mode at creation so a capture
// directory can never be repurposed as a staging or production workspace.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  openPilotDatabase, validatePilotBusiness, type PilotBusiness,
} from './domain.ts';

export type WorkspaceMode = 'local-capture' | 'staging';

export interface PilotWorkspace {
  dir: string;
  dbPath: string;
  mode: WorkspaceMode;
  business: PilotBusiness & { id?: string };
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    chmodSync(path, 0o700);
  }
}

function ensurePrivateFile(path: string): void {
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) chmodSync(path, 0o600);
}

function ensureWorkspaceTable(dbPath: string): void {
  const db = openPilotDatabase(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_workspace (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      mode TEXT NOT NULL CHECK(mode IN ('local-capture','staging')),
      business_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.close();
}

export function initPilotWorkspace(dir: string, profilePath: string, mode: WorkspaceMode): PilotWorkspace {
  if (!['local-capture', 'staging'].includes(mode)) throw new Error('workspace mode invalid');
  let parsed: any;
  try { parsed = JSON.parse(readFileSync(profilePath, 'utf8')); } catch { throw new Error('profile JSON could not be read'); }
  const business = validatePilotBusiness(parsed) as PilotBusiness & { id?: string };
  ensurePrivateDirectory(dir);
  const profileDest = join(dir, 'profile.json');
  const dbPath = join(dir, 'pilot.sqlite');
  if (!existsSync(profileDest)) {
    copyFileSync(profilePath, profileDest);
    chmodSync(profileDest, 0o600);
  } else ensurePrivateFile(profileDest);
  ensureWorkspaceTable(dbPath);
  ensurePrivateFile(dbPath);
  const db = openPilotDatabase(dbPath);
  try {
    const existing = db.prepare('SELECT * FROM pilot_workspace WHERE id = 1').get() as any;
    if (existing) {
      if (String(existing.mode) !== mode) throw new Error('workspace_mode_mismatch');
      if (String(existing.business_id) !== String(business.id ?? business.name)) throw new Error('workspace_business_mismatch');
    } else {
      db.prepare('INSERT INTO pilot_workspace(id, mode, business_id, created_at) VALUES (1, ?, ?, ?)')
        .run(mode, String(business.id ?? business.name), new Date().toISOString());
    }
  } finally { db.close(); }
  return { dir, dbPath, mode, business };
}

export function loadPilotWorkspace(dir: string, requestedMode?: WorkspaceMode): PilotWorkspace {
  ensurePrivateDirectory(dir);
  const profilePath = join(dir, 'profile.json');
  const dbPath = join(dir, 'pilot.sqlite');
  if (!existsSync(profilePath) || !existsSync(dbPath)) throw new Error('workspace_not_initialised');
  ensurePrivateFile(profilePath);
  ensurePrivateFile(dbPath);
  let parsed: any;
  try { parsed = JSON.parse(readFileSync(profilePath, 'utf8')); } catch { throw new Error('profile JSON could not be read'); }
  const business = validatePilotBusiness(parsed) as PilotBusiness & { id?: string };
  ensureWorkspaceTable(dbPath);
  const db = openPilotDatabase(dbPath);
  let row: any;
  try { row = db.prepare('SELECT * FROM pilot_workspace WHERE id = 1').get(); } finally { db.close(); }
  if (!row) throw new Error('workspace_not_initialised');
  const mode = String(row.mode) as WorkspaceMode;
  if (requestedMode && requestedMode !== mode) throw new Error('workspace_mode_mismatch');
  if (String(row.business_id) !== String(business.id ?? business.name)) throw new Error('workspace_business_mismatch');
  return { dir, dbPath, mode, business };
}
