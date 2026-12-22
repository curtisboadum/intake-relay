import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initPilotWorkspace, loadPilotWorkspace } from '../src/v2/workspace.ts';

test('workspace mode is pinned and private so capture data cannot be reused as staging', () => {
  const dir = mkdtempSync(join(tmpdir(), 'intake-relay-v2-workspace-'));
  try {
    const workspace = join(dir, 'private');
    const created = initPilotWorkspace(workspace, resolve('config/pilot-alder-pine.json'), 'local-capture');
    assert.equal(created.mode, 'local-capture');
    assert.equal(statSync(workspace).mode & 0o077, 0);
    assert.equal(statSync(join(workspace, 'profile.json')).mode & 0o077, 0);
    assert.equal(statSync(join(workspace, 'pilot.sqlite')).mode & 0o077, 0);
    assert.equal(loadPilotWorkspace(workspace, 'local-capture').business.id, 'alder-pine');
    assert.throws(() => loadPilotWorkspace(workspace, 'staging'), /mode_mismatch/);
    assert.throws(() => initPilotWorkspace(workspace, resolve('config/pilot-alder-pine.json'), 'staging'), /mode_mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
