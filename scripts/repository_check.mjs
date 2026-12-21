// IR-08 B: offline repository documentation and security checks.
// The module never mutates the tree and never touches the network. It reads the
// explicit relative file list it is given, returns only safe path and check
// names, and is shared by the test suite and the CLI in this same file.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REQUIRED_FILES = Object.freeze([
  'README.md',
  'SECURITY.md',
  'LICENSE',
  'CHANGELOG.md',
  'EVIDENCE.md',
  '.github/workflows/ci.yml',
]);

const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
const HTML_FILE = /\.(?:html?|xhtml)$/i;
const BINARY_FILE =
  /\.(?:pdf|woff2?|ttf|otf|png|jpe?g|gif|ico|webp|avif|zip|gz|tgz|db|sqlite3?|mp[34]|m4a|wav|webm|mov)$/i;
const ENV_FILE = /^\.env(?:\.(?!example$|sample$|template$)[A-Za-z0-9_.-]+)?$/;

// Every expression below is written so that it cannot match its own source text.
const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const TOKEN_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /AKIA[0-9A-Z]{16}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /sk_live_[A-Za-z0-9]{24,}/,
  /sk-proj-[A-Za-z0-9_-]{20,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /npm_[A-Za-z0-9]{36}/,
];
const CREDENTIAL_ASSIGNMENT =
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)\s*[:=]\s*["']?([A-Za-z0-9+/_=-]{16,})/gi;
const PLACEHOLDER =
  /(?:example|placeholder|dummy|fake|sample|synthetic|redacted|changeme|replace|your[_-]?|xxxx|\$\{|\{\{|<|>|\.\.\.|process\.env)/i;
const PRIVATE_PATH = new RegExp(
  `(?:^|[\\s"'\\\`(:=])/(?:${['Users', 'home'].join('|')})/[A-Za-z0-9._-]+/`,
);
const WINDOWS_PRIVATE_PATH = new RegExp(
  `(?:^|[\\s"'\\\`(:=])[A-Za-z]:${'\\\\'}(?:Users|Documents and Settings)${'\\\\'}[A-Za-z0-9._ -]+${'\\\\'}`,
);
const EXTERNAL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
// Documents whose public URL root differs from their path in the tree. Links
// are still checked against the files that are actually served.
const SERVED_DOCUMENTS = new Map([
  ['demo/form.html', 'demo/form.html'],
  ['scripts/report/metrics.html', 'docs/metrics.html'],
]);
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const INLINE_LINK = /!?\[[^\]\n]*\]\(([^)\n]*)\)/g;
const REFERENCE_LINK = /^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/gm;
const HTML_ATTRIBUTE = /\b(href|src|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

function shannon(value) {
  const counts = new Map();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    result -= probability * Math.log2(probability);
  }
  return result;
}

function isLikelyCredential(value) {
  if (value.length < 20) return false;
  if (PLACEHOLDER.test(value)) return false;
  // Hex digests are fixture hashes and identifiers, not credentials.
  if (/^[0-9a-f]+$/i.test(value)) return false;
  // An all-caps constant with underscores is a symbol name, not a secret value.
  if (/^[A-Z][A-Z0-9_]*$/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(value),
  ).length;
  return classes >= 2 && shannon(value) >= 3.5;
}

function classifyEntry(entry) {
  if (typeof entry !== 'string' || entry.length === 0) return { kind: 'invalid' };
  const normalized = entry.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return { kind: 'invalid' };
  const segments = normalized.split('/');
  if (segments.includes('..')) return { kind: 'invalid' };
  if (segments[0] === '.git') return { kind: 'ignore' };
  const rel = segments.filter((segment) => segment !== '.' && segment !== '').join('/');
  if (rel.length === 0) return { kind: 'invalid' };
  return { kind: 'ok', rel };
}

function readText(full, rel) {
  if (BINARY_FILE.test(rel)) return null;
  let buffer;
  try {
    buffer = readFileSync(full);
  } catch {
    return null;
  }
  if (buffer.includes(0)) return null;
  return buffer.toString('utf8');
}

function stripMarkdownCode(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      kept.push('');
      continue;
    }
    if (marker) {
      fence = marker[1];
      kept.push('');
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').replace(/(`+)([\s\S]*?)\1/g, (span) => span.replace(/[^\n]/g, ' '));
}

function linkTarget(raw) {
  const value = raw.trim();
  if (value.startsWith('<')) {
    const end = value.indexOf('>');
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  return value.split(/\s+/)[0] ?? '';
}

function schemeOf(value) {
  const match = SCHEME.exec(value);
  return match ? match[1].toLowerCase() : null;
}

function checkTarget(rel, raw, base, add, prefix) {
  const target = raw.trim();
  if (target.length === 0 || target.startsWith('#')) return;
  const first = schemeOf(target);
  if (first !== null) {
    if (EXTERNAL_SCHEMES.has(first)) return;
    add(rel, `${prefix}-unsafe-scheme`);
    return;
  }
  if (target.startsWith('//')) return;
  const cut = target.search(/[?#]/);
  let path = cut === -1 ? target : target.slice(0, cut);
  if (path.length === 0) return;
  try {
    path = decodeURIComponent(path);
  } catch {
    add(rel, `${prefix}-invalid`);
    return;
  }
  // Decoding must not hide a scheme or a fragment.
  const second = schemeOf(path);
  if (second !== null) {
    if (EXTERNAL_SCHEMES.has(second)) return;
    add(rel, `${prefix}-unsafe-scheme`);
    return;
  }
  path = path.split(/[?#]/)[0];
  if (path.length === 0 || path.startsWith('#')) return;
  if (path.includes('\0')) {
    add(rel, `${prefix}-invalid`);
    return;
  }
  path = path.replace(/\\/g, '/');
  if (path.startsWith('//')) return;
  if (/^[A-Za-z]:\//.test(path)) {
    add(rel, `${prefix}-outside-root`);
    return;
  }
  const served = SERVED_DOCUMENTS.get(rel);
  const documentDir = dirname(resolve(base, served ?? rel));
  if (path.startsWith('/')) {
    if (served === undefined) {
      add(rel, `${prefix}-outside-root`);
      return;
    }
    const resolved = resolve(documentDir, path.replace(/^\/+/, ''));
    if (resolved !== documentDir && !resolved.startsWith(documentDir + sep)) {
      add(rel, `${prefix}-outside-root`);
      return;
    }
    if (!existsSync(resolved)) add(rel, `${prefix}-missing`);
    return;
  }
  const resolved = resolve(documentDir, path);
  if (resolved !== base && !resolved.startsWith(base + sep)) {
    add(rel, `${prefix}-outside-root`);
    return;
  }
  if (!existsSync(resolved)) add(rel, `${prefix}-missing`);
}

function checkMarkdown(rel, text, base, add) {
  const source = stripMarkdownCode(text);
  for (const match of source.matchAll(INLINE_LINK)) {
    checkTarget(rel, linkTarget(match[1]), base, add, 'markdown-link');
  }
  for (const match of source.matchAll(REFERENCE_LINK)) {
    checkTarget(rel, linkTarget(match[1]), base, add, 'markdown-link');
  }
}

function checkHtml(rel, text, base, add) {
  const source = text.replace(/<!--[\s\S]*?-->/g, '');
  for (const match of source.matchAll(HTML_ATTRIBUTE)) {
    checkTarget(rel, match[2] ?? match[3] ?? match[4] ?? '', base, add, 'html-reference');
  }
}

function checkSecrets(rel, text, add) {
  if (PRIVATE_KEY_HEADER.test(text)) add(rel, 'secret-private-key');
  if (TOKEN_PATTERNS.some((pattern) => pattern.test(text))) add(rel, 'secret-token');
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT)) {
    if (isLikelyCredential(match[1])) {
      add(rel, 'secret-credential');
      break;
    }
  }
  if (PRIVATE_PATH.test(text) || WINDOWS_PRIVATE_PATH.test(text)) add(rel, 'private-path');
}

export function checkRepository(root, files) {
  const base = resolve(root);
  const errors = [];
  const seen = new Set();
  const add = (path, check) => {
    const key = `${path}\0${check}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ path, check });
  };

  for (const entry of files ?? []) {
    const classified = classifyEntry(entry);
    if (classified.kind === 'ignore') continue;
    if (classified.kind === 'invalid') {
      add('(file-list)', 'file-list-invalid');
      continue;
    }
    const rel = classified.rel;
    if (ENV_FILE.test(basename(rel))) add(rel, 'env-file');
    const full = resolve(base, rel);
    if (full !== base && !full.startsWith(base + sep)) {
      add(rel, 'file-list-invalid');
      continue;
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      add(rel, 'file-missing');
      continue;
    }
    const text = readText(full, rel);
    if (text === null) continue;
    if (MARKDOWN_FILE.test(rel)) checkMarkdown(rel, text, base, add);
    if (HTML_FILE.test(rel)) checkHtml(rel, text, base, add);
    checkSecrets(rel, text, add);
  }

  return errors.sort((left, right) =>
    left.path === right.path
      ? left.check.localeCompare(right.check)
      : left.path.localeCompare(right.path),
  );
}

function listTrackedFiles(root) {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || !result.stdout) return null;
  return result.stdout
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0);
}

function main() {
  const root = resolve(process.cwd());
  const files = listTrackedFiles(root);
  if (files === null) {
    console.error('repository_check: cannot list tracked files');
    process.exitCode = 1;
    return;
  }
  const errors = checkRepository(root, files);
  for (const required of REQUIRED_FILES) {
    if (!files.includes(required)) errors.push({ path: required, check: 'required-file-missing' });
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`${error.path}: ${error.check}`);
    process.exitCode = 1;
    return;
  }
  console.log('repository_check: ok');
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main();
  } catch {
    console.error('repository_check: failed');
    process.exitCode = 1;
  }
}
