// IR-10: build the static engineering exhibit page from the real workflow,
// benchmark report and recorded walkthrough. Paths resolve from this module,
// so the CLI works from any working directory. --check compares the page byte
// for byte and never writes.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadView } from './engineering_view.mjs';
import { renderView } from './engineering_template.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PAGE = 'docs/engineering.html';

function fail(message) {
  throw new Error(`engineering build: ${message}`);
}

function readText(root, path, label) {
  try {
    return readFileSync(resolve(root, path), 'utf8');
  } catch {
    return fail(`${label} is missing`);
  }
}

function readJson(root, path, label) {
  const raw = readText(root, path, label);
  try {
    return JSON.parse(raw);
  } catch {
    return fail(`${label} is not valid JSON`);
  }
}

function render(root) {
  const workflow = readJson(root, 'workflows/intake-relay.json', 'workflows/intake-relay.json');
  const benchmark = readJson(root, 'docs/benchmark.json', 'docs/benchmark.json');
  const demo = readText(root, 'docs/demo.md', 'docs/demo.md');
  return renderView(loadView(workflow, benchmark, demo));
}

export function buildEngineering(root = ROOT) {
  const html = render(root);
  try {
    writeFileSync(resolve(root, PAGE), html, 'utf8');
  } catch {
    fail(`cannot write ${PAGE}`);
  }
  return html;
}

export function checkEngineering(root = ROOT) {
  const expected = Buffer.from(render(root), 'utf8');
  let actual;
  try {
    actual = readFileSync(resolve(root, PAGE));
  } catch {
    return fail(`${PAGE} is missing`);
  }
  if (!expected.equals(actual)) fail(`${PAGE} is stale`);
}

function main(argv) {
  if (argv.length === 0) {
    buildEngineering();
    return;
  }
  if (argv.length === 1 && argv[0] === '--check') {
    checkEngineering();
    return;
  }
  console.error('build_engineering: unknown argument');
  process.exitCode = 1;
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'build_engineering: failed');
    process.exitCode = 1;
  }
}
