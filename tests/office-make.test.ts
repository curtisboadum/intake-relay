// Office launch targets: DATA_DIR is required, quoted and never expanded by
// make, PROFILE defaults to an absolute repository path, and init is refused a
// second time. Every workspace and marker lives under a per-test mkdtemp root.
// No service starts, no mail is sent and no real provider is contacted.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function temporaryRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-office-make-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function make(target: string, values: Record<string, string | undefined>): ReturnType<typeof spawnSync> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return spawnSync('make', ['--no-print-directory', target], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env,
  });
}

function profileId(directory: string): string {
  return (JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8')) as { id: string }).id;
}

test('office-init accepts a DATA_DIR with spaces and office-check validates it', (t) => {
  const root = temporaryRoot(t);
  const dataDir = join(root, 'office space');

  const init = make('office-init', { DATA_DIR: dataDir });
  assert.equal(init.status, 0, String(init.stderr));
  assert.equal(profileId(dataDir), 'alder-pine');

  const check = make('office-check', { DATA_DIR: dataDir });
  assert.equal(check.status, 0, String(check.stderr));
  const report = JSON.parse(String(check.stdout).trim()) as Record<string, unknown>;
  assert.equal(report.ok, true);
  assert.equal(report.command, 'check');
});

test('office-init refuses a second init of the same DATA_DIR', (t) => {
  const root = temporaryRoot(t);
  const dataDir = join(root, 'office');
  assert.equal(make('office-init', { DATA_DIR: dataDir }).status, 0);

  const again = make('office-init', { DATA_DIR: dataDir });
  assert.notEqual(again.status, 0);
  assert.match(`${String(again.stdout)}${String(again.stderr)}`, /error/);
  assert.deepEqual(readdirSync(root), ['office']);
});

test('DATA_DIR must be explicitly passed or exported', (t) => {
  temporaryRoot(t);
  const result = make('office-init', { DATA_DIR: undefined });
  assert.notEqual(result.status, 0);
  assert.match(String(result.stderr), /DATA_DIR/);
});

test('DATA_DIR is quoted, so shell metacharacters stay inert', (t) => {
  const root = temporaryRoot(t);
  const literalName = 'office ; echo INJECTED';
  const dataDir = join(root, literalName);

  const init = make('office-init', { DATA_DIR: dataDir });
  assert.equal(init.status, 0, String(init.stderr));
  assert.doesNotMatch(String(init.stdout), /INJECTED/);
  assert.ok(existsSync(dataDir));
});

test('office-init defaults PROFILE to $PWD and accepts an absolute override', (t) => {
  const root = temporaryRoot(t);
  const first = join(root, 'alder');
  assert.equal(make('office-init', { DATA_DIR: first, PROFILE: undefined }).status, 0);
  assert.equal(profileId(first), 'alder-pine');

  const second = join(root, 'north');
  const north = join(REPO_ROOT, 'config', 'north-studio.json');
  assert.equal(make('office-init', { DATA_DIR: second, PROFILE: north }).status, 0);
  assert.equal(profileId(second), 'north-studio');

  // Relative profile sources are refused by the business CLI, not by make.
  const relative = make('office-init', {
    DATA_DIR: join(root, 'relative'),
    PROFILE: 'config/alder-pine.json',
  });
  assert.notEqual(relative.status, 0);
  assert.equal(existsSync(join(root, 'relative')), false);
});
