// Mutation checker: proves the named tests actually catch four specific faults.
// Each mutant is applied only to a disposable copy of the repository inputs.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Mutant {
  label: string;
  file: string;
  testFile: string;
  testName: string;
  mutate: (source: string) => string;
}

interface RunResult {
  status: number | null;
  timedOut: boolean;
  tap: string;
}

interface TapResult {
  ok: boolean;
  notOk: boolean;
  assertion: boolean;
}

const REQUIRED = ['src', 'tests', 'fixtures', '01_contract'];
const TIMEOUT_MS = 20_000;

const MUTANTS: Mutant[] = [
  {
    label: 'approval policy forced false',
    file: 'src/state.ts',
    testFile: 'tests/approval.test.ts',
    testName: 'receive issues a token and delivery waits for approval',
    mutate: (source) =>
      replaceUnique(
        source,
        "function requiresApproval(lead: Record<string, any>, inferredService = ''): boolean {",
        "function requiresApproval(lead: Record<string, any>, inferredService = ''): boolean {\n  return false;",
        'mutation 1',
      ),
  },
  {
    label: 'idempotency ledger writes disabled',
    file: 'src/state.ts',
    testFile: 'tests/idempotency.test.ts',
    testName: 'new event id and key with the same contact dedupe to the same intake',
    mutate: (source) =>
      replaceUnique(
        source,
        'for (const id of identifiers) {\n      db.prepare(',
        'for (const id of []) {\n      db.prepare(',
        'mutation 2',
      ),
  },
  {
    label: 'dead-letter persistence disabled',
    file: 'src/dead_letter.ts',
    testFile: 'tests/delivery.test.ts',
    testName: 'fatal transport dead-letters immediately',
    mutate: (source) =>
      replaceUnique(
        source,
        'export function recordDeadLetter(db: DatabaseSync, input: DeadLetterInput): number {',
        'export function recordDeadLetter(db: DatabaseSync, input: DeadLetterInput): number {\n  return 0;',
        'mutation 3',
      ),
  },
  {
    label: 'persisted gate disabled',
    file: 'src/db.ts',
    testFile: 'tests/persisted-policy.test.ts',
    testName: 'stored approval requirement cannot be bypassed with a forged or missing flag',
    mutate: (source) => replaceUnique(source, 'Number(row.requires_approval) === 1', 'false', 'mutation 4'),
  },
];

function fail(message: string): never {
  throw new Error(message);
}

function replaceUnique(source: string, anchor: string, replacement: string, label: string): string {
  const first = source.indexOf(anchor);
  if (first === -1) fail(`${label}: anchor not found`);
  if (source.indexOf(anchor, first + anchor.length) !== -1) fail(`${label}: anchor is not unique`);
  if (anchor === replacement) fail(`${label}: replacement equals anchor`);
  return source.slice(0, first) + replacement + source.slice(first + anchor.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runTest(cwd: string, testFile: string, testName: string): RunResult {
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', `--test-name-pattern=^${escapeRegExp(testName)}$`, testFile],
    { cwd, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  );
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM' || result.status === null;
  return { status: result.status, timedOut, tap: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
}

function tapResult(tap: string, name: string): TapResult {
  const lines = tap.split(/\r?\n/);
  let ok = false;
  let notOk = false;
  let assertion = false;
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(not ok|ok) \d+ - (.*)$/.exec(lines[i]);
    if (!match || match[2] !== name) continue;
    if (match[1] === 'ok') {
      ok = true;
      continue;
    }
    notOk = true;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^(not ok|ok) \d+ - /.test(lines[j]) || /^1\.\.\d+/.test(lines[j])) break;
      if (/^\s*(code|error): 'ERR_ASSERTION'\s*$/.test(lines[j])) {
        assertion = true;
        break;
      }
    }
  }
  return { ok, notOk, assertion };
}

function summarize(tap: string, temp: string): string {
  const lines = tap
    .split(/\r?\n/)
    .filter((line) => /not ok|ERR_|error:|SyntaxError|Timed out/.test(line))
    .slice(0, 6)
    .map((line) =>
      line
        .split(temp)
        .join('<tmp>')
        .replace(/\/Users\/[^/\s]+/g, '<home>')
        .trim(),
    );
  return lines.length > 0 ? ` (${lines.join(' | ')})` : '';
}

function main(): number {
  const root = process.cwd();
  for (const entry of REQUIRED) {
    if (!existsSync(join(root, entry))) fail(`missing required repository path: ${entry}`);
  }

  const temp = mkdtempSync(join(tmpdir(), 'intake-relay-mutations-'));
  const originals = new Map<string, string>();

  try {
    for (const entry of REQUIRED) cpSync(join(root, entry), join(temp, entry), { recursive: true });
    if (existsSync(join(root, 'package.json'))) {
      cpSync(join(root, 'package.json'), join(temp, 'package.json'));
    }

    MUTANTS.forEach((mutant, index) => {
      const number = index + 1;

      const baseline = runTest(temp, mutant.testFile, mutant.testName);
      if (baseline.timedOut) fail(`mutation ${number}: baseline timed out after ${TIMEOUT_MS}ms`);
      const baselineTap = tapResult(baseline.tap, mutant.testName);
      if (baseline.status !== 0 || !baselineTap.ok || baselineTap.notOk) {
        fail(
          `mutation ${number}: baseline did not pass '${mutant.testName}'` +
            summarize(baseline.tap, temp),
        );
      }
      console.log(`mutation ${number} baseline: ok - ${mutant.testName}`);

      const target = join(temp, mutant.file);
      const original = readFileSync(target, 'utf8');
      originals.set(mutant.file, original);
      writeFileSync(target, mutant.mutate(original), 'utf8');

      const killed = runTest(temp, mutant.testFile, mutant.testName);
      if (killed.timedOut) fail(`mutation ${number}: mutant timed out after ${TIMEOUT_MS}ms`);
      const killedTap = tapResult(killed.tap, mutant.testName);
      if (killed.status === 0 || !killedTap.notOk || !killedTap.assertion) {
        fail(
          `mutation ${number}: mutant survived '${mutant.testName}' (${mutant.label})` +
            summarize(killed.tap, temp),
        );
      }
      console.log(`mutation ${number} killed: not ok (ERR_ASSERTION) - ${mutant.testName}`);

      writeFileSync(target, original, 'utf8');
      originals.delete(mutant.file);
    });

    console.log(`mutation check passed: ${MUTANTS.length}/${MUTANTS.length} mutants killed`);
    return 0;
  } finally {
    for (const [file, content] of originals) writeFileSync(join(temp, file), content, 'utf8');
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  process.exitCode = main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}
