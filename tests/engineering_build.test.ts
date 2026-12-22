// IR-10: the engineering page build is exercised against a temporary copy of
// the inputs, so the repository checkout is never written to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { buildEngineering, checkEngineering } from '../scripts/build_engineering.mjs';
import { loadView } from '../scripts/engineering_view.mjs';
import { renderView } from '../scripts/engineering_template.mjs';

const INPUTS = [
  ['../workflows/intake-relay.json', 'workflows/intake-relay.json'],
  ['../docs/benchmark.json', 'docs/benchmark.json'],
  ['../docs/demo.md', 'docs/demo.md'],
] as const;
const CLI_FILES = ['build_engineering.mjs', 'engineering_view.mjs', 'engineering_template.mjs'];
const PAGE = 'docs/engineering.html';

const WORKFLOW = JSON.parse(
  readFileSync(new URL('../workflows/intake-relay.json', import.meta.url), 'utf8'),
);
const BENCHMARK = JSON.parse(
  readFileSync(new URL('../docs/benchmark.json', import.meta.url), 'utf8'),
);
const DEMO = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8');

function temp(t: any, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixtureRoot(t: any): string {
  const root = temp(t, 'ir10-build-');
  mkdirSync(join(root, 'workflows'));
  mkdirSync(join(root, 'docs'));
  for (const [source, target] of INPUTS) {
    copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(root, target));
  }
  return root;
}

test('the build writes the rendered page and repeats byte for byte', (t) => {
  const root = fixtureRoot(t);
  const page = join(root, PAGE);
  assert.equal(existsSync(page), false);

  const first = buildEngineering(root);
  assert.equal(first, renderView(loadView(WORKFLOW, BENCHMARK, DEMO)));
  assert.equal(readFileSync(page, 'utf8'), first);

  assert.equal(buildEngineering(root), first);
  assert.equal(readFileSync(page, 'utf8'), first);
});

test('the check accepts the built page and writes nothing', (t) => {
  const root = fixtureRoot(t);
  const page = join(root, PAGE);
  buildEngineering(root);
  const before = readFileSync(page, 'utf8');

  checkEngineering(root);

  assert.equal(readFileSync(page, 'utf8'), before);
});

test('the check refuses a missing page and does not create it', (t) => {
  const root = fixtureRoot(t);
  const page = join(root, PAGE);

  assert.throws(() => checkEngineering(root), /engineering\.html is missing/);
  assert.equal(existsSync(page), false);
});

test('the check refuses a stale page and leaves it untouched', (t) => {
  const root = fixtureRoot(t);
  const page = join(root, PAGE);
  buildEngineering(root);
  writeFileSync(page, `${readFileSync(page, 'utf8')}\n`);
  const stale = readFileSync(page, 'utf8');

  assert.throws(() => checkEngineering(root), /engineering\.html is stale/);
  assert.equal(readFileSync(page, 'utf8'), stale);
});

test('the CLI resolves inputs from its module, not the working directory', (t) => {
  const root = fixtureRoot(t);
  mkdirSync(join(root, 'scripts'));
  for (const name of CLI_FILES) {
    copyFileSync(
      fileURLToPath(new URL(`../scripts/${name}`, import.meta.url)),
      join(root, 'scripts', name),
    );
  }
  const elsewhere = temp(t, 'ir10-cwd-');
  const page = join(root, PAGE);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts', 'build_engineering.mjs'), ...args], {
      cwd: elsewhere,
      encoding: 'utf8',
      timeout: 15_000,
    });

  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(page));
  assert.equal(existsSync(join(elsewhere, PAGE)), false);

  result = run('--check');
  assert.equal(result.status, 0, result.stderr);

  writeFileSync(page, 'stale');
  result = run('--check');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stale/);

  rmSync(page);
  result = run('--check');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing/);

  result = run('--bogus');
  assert.notEqual(result.status, 0);
  assert.ok(!result.stderr.includes('--bogus'));
});
