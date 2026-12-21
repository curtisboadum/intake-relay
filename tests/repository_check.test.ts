// IR-08 B: offline repository checks run against isolated synthetic fixtures.
// Nothing here reads the real repository data or writes outside a temp directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkRepository } from '../scripts/repository_check.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/repository_check.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REQUIRED = [
  'README.md',
  'SECURITY.md',
  'LICENSE',
  'CHANGELOG.md',
  'EVIDENCE.md',
  '.github/workflows/ci.yml',
];

function fixture(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'repo-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root: string, rel: string, content: string | Buffer): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function findings(errors: Array<{ path: string; check: string }>): string[] {
  return errors.map((error) => `${error.path}:${error.check}`).sort();
}

function writeRequired(root: string): void {
  for (const rel of REQUIRED) {
    write(root, rel, rel.endsWith('.yml') ? 'name: ci\n' : `# ${rel}\n`);
  }
}

function runCli(cwd: string) {
  return spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('a valid tiny fixture has no findings', (t) => {
  const root = fixture(t);
  write(
    root,
    'README.md',
    [
      '# Fixture',
      '',
      '[guide](docs/guide.md) [site](https://example.test/x) [top](#top)',
      '',
      '`[broken](missing-inline.md)`',
      '',
      '```',
      '[broken](missing-fenced.md)',
      '```',
      '',
    ].join('\n'),
  );
  write(root, 'docs/guide.md', '# Guide\n\n[back](../README.md)\n');
  write(root, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  write(root, 'src/config.ts', "const password = 'example-placeholder';\n");
  assert.deepEqual(
    checkRepository(root, ['README.md', 'docs/guide.md', 'assets/logo.png', 'src/config.ts']),
    [],
  );
});

test('markdown links with encoding and traversal never resolve outside', (t) => {
  const root = fixture(t);
  write(
    root,
    'notes/readme.md',
    [
      '[missing](missing%20file.md)',
      '[up](../../outside.md)',
      '[encoded](%2e%2e%2f%2e%2e%2foutside.md)',
      '[absolute](/etc/passwd)',
    ].join('\n'),
  );
  const errors = checkRepository(root, ['notes/readme.md']);
  assert.deepEqual(findings(errors), [
    'notes/readme.md:markdown-link-missing',
    'notes/readme.md:markdown-link-outside-root',
  ]);
  assert.ok(!JSON.stringify(errors).includes('outside.md'));
});

test('markdown code spans, fences, anchors and http links are ignored', (t) => {
  const root = fixture(t);
  write(
    root,
    'notes.md',
    [
      '`[inline](missing-inline.md)`',
      '```',
      '[fenced](missing-fenced.md)',
      '```',
      '[anchor](#section)',
      '[http](https://example.test/x)',
      '[mail](mailto:test@example.test)',
    ].join('\n'),
  );
  assert.deepEqual(checkRepository(root, ['notes.md']), []);
});

test('html local references are checked for href src and poster', (t) => {
  const root = fixture(t);
  write(root, 'anchor.html', '<a href="missing.html">x</a>');
  write(root, 'image.html', '<img src="missing.png">');
  write(root, 'media.html', '<video poster="missing.jpg"></video>');
  write(root, 'script.html', '<script src="missing.js"></script>');
  assert.deepEqual(findings(checkRepository(root, [
    'anchor.html',
    'image.html',
    'media.html',
    'script.html',
  ])), [
    'anchor.html:html-reference-missing',
    'image.html:html-reference-missing',
    'media.html:html-reference-missing',
    'script.html:html-reference-missing',
  ]);
});

test('suspicious url schemes are rejected in markdown and html', (t) => {
  const root = fixture(t);
  write(root, 'a.md', '[x](javascript:alert(1)) [y](data:text/html,hi)');
  write(root, 'b.html', '<a href="vbscript:msgbox(1)">x</a>');
  assert.deepEqual(findings(checkRepository(root, ['a.md', 'b.html'])), [
    'a.md:markdown-link-unsafe-scheme',
    'b.html:html-reference-unsafe-scheme',
  ]);
});

test('split fake secrets are detected and never echoed', (t) => {
  const root = fixture(t);
  const fakeGithub = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');
  const fakePassword = ['Zx9', 'Qw8', 'Er7', 'Ty6', 'Ui5', 'Op4', 'As3'].join('');
  const fakeKey = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const fixtureHash = '821bca00f0003860b0ef73d0d50a10f6bf0ea652';
  write(
    root,
    'src/config.ts',
    [
      `const githubToken = "${fakeGithub}";`,
      `const dbPassword = "${fakePassword}";`,
      fakeKey,
      `const idempotency = "${fixtureHash}";`,
    ].join('\n'),
  );
  const errors = checkRepository(root, ['src/config.ts']);
  assert.deepEqual(findings(errors), [
    'src/config.ts:secret-credential',
    'src/config.ts:secret-private-key',
    'src/config.ts:secret-token',
  ]);
  const serialized = JSON.stringify(errors);
  for (const value of [fakeGithub, fakePassword, 'PRIVATE KEY', fixtureHash]) {
    assert.ok(!serialized.includes(value));
  }
});

test('real env files are flagged but examples are not', (t) => {
  const root = fixture(t);
  write(root, '.env', 'PORT=1\n');
  write(root, '.env.example', 'PORT=1\n');
  assert.deepEqual(findings(checkRepository(root, ['.env', '.env.example'])), ['.env:env-file']);
});

test('embedded private filesystem paths are flagged', (t) => {
  const root = fixture(t);
  const privatePath = ['', 'Users', 'alice', 'work', 'notes.md'].join('/');
  write(root, 'docs/note.md', `Local ${privatePath}\n`);
  write(root, 'docs/url.md', 'See https://example.test/home/alice/page\n');
  assert.deepEqual(findings(checkRepository(root, ['docs/note.md', 'docs/url.md'])), [
    'docs/note.md:private-path',
  ]);
});

test('binary files are skipped', (t) => {
  const root = fixture(t);
  const fakeGithub = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');
  write(root, 'asset.woff2', Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(fakeGithub)]));
  assert.deepEqual(checkRepository(root, ['asset.woff2']), []);
});

test('git metadata is ignored', (t) => {
  const root = fixture(t);
  write(root, '.git/config', '[remote]\n');
  assert.deepEqual(checkRepository(root, ['.git/config']), []);
});

test('the checker and this test file do not flag themselves', () => {
  assert.deepEqual(
    checkRepository(REPO_ROOT, ['scripts/repository_check.mjs', 'tests/repository_check.test.ts']),
    [],
  );
});

test('the cli fails closed when tracked files cannot be listed', (t) => {
  const root = fixture(t);
  const result = runCli(root);
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.status, 0);
  assert.match(output, /cannot list tracked files/);
  assert.ok(!output.includes(root));
});

test('the cli accepts a clean staged mini repository', (t) => {
  const root = fixture(t);
  git(root, 'init', '-q');
  writeRequired(root);
  write(root, 'README.md', '# Fixture\n\n[guide](docs/guide.md)\n');
  write(root, 'docs/guide.md', '# Guide\n');
  git(root, 'add', '-A');
  const result = runCli(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /repository_check: ok/);
});

test('the cli requires the documentation set', (t) => {
  const root = fixture(t);
  git(root, 'init', '-q');
  writeRequired(root);
  rmSync(join(root, 'CHANGELOG.md'));
  git(root, 'add', '-A');
  const result = runCli(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^CHANGELOG\.md: required-file-missing$/m);
});

test('the cli reports only paths and check names', (t) => {
  const root = fixture(t);
  git(root, 'init', '-q');
  writeRequired(root);
  const fakeGithub = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');
  write(root, 'docs/leak.md', '[run](javascript:alert(1))\n');
  write(root, 'src/leak.ts', `const token = "${fakeGithub}";\n`);
  git(root, 'add', '-A');
  const result = runCli(root);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1);
  assert.match(output, /docs\/leak\.md: markdown-link-unsafe-scheme/);
  assert.match(output, /src\/leak\.ts: secret-token/);
  assert.ok(!output.includes(fakeGithub));
  assert.ok(!output.includes('alert(1)'));
  assert.ok(!output.includes(root));
});
