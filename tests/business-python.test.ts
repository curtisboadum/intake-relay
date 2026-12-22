// Behaviour specification for the startup mail-runtime preflight.
// The preflight is inert: one isolated `python3 -I` probe with a sanitized
// environment, a fixed short timeout and one bounded operator code. These
// tests never bind a service, send mail, set a live flag or use --smtp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError, runCli } from '../scripts/business.ts';

const submitScript = join(import.meta.dirname, '..', 'scripts', 'submit_mail.py');

function mailModule(): Promise<any> {
  return import('../scripts/business.ts');
}

function isUnavailable(error: any): boolean {
  return error instanceof CliError && error.code === 'MAIL_RUNTIME_UNAVAILABLE';
}

// A stand-in interpreter: a Node executable that records argv and the exact
// child environment, then exits with the requested code. No real Python, no
// network, no mail and no service bind is involved.
async function fakeInterpreter(options: { exitCode?: number } = {}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ir-business-python-'));
  const record = join(directory, 'record.json');
  const source = [
    `#!${process.execPath}`,
    `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));`,
    `process.exit(${options.exitCode ?? 0});`,
  ].join('\n');
  await writeFile(join(directory, 'python3'), `${source}\n`, { mode: 0o755 });
  return directory;
}

function fakeInbox(): Record<string, any> {
  return {
    port: 45999,
    child: { exitCode: null, signalCode: null, kill: () => true },
    exited: new Promise<number | null>(() => {}),
    stop: async () => {},
  };
}

test('a missing interpreter is one bounded code and the timeout is short and fixed', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'ir-business-python-'));
  try {
    const module = await mailModule();
    assert.equal(module.MAIL_RUNTIME_TIMEOUT_MS, 5000);
    await assert.rejects(
      async () =>
        module.checkMailRuntime({
          env: { PATH: join(empty, 'does-not-exist') },
          scriptPath: submitScript,
        }),
      isUnavailable,
    );
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test('a working interpreter is probed with -I, the required imports and a sanitized environment', async () => {
  const directory = await fakeInterpreter();
  try {
    const module = await mailModule();
    module.checkMailRuntime({
      env: {
        PATH: directory,
        DEVELOPER_DIR: '/Library/Developer/CommandLineTools',
        SECRET_TOKEN: 'must-not-leak',
        PYTHONHOME: '/must/not/leak',
      },
      scriptPath: submitScript,
    });
    const seen = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    assert.deepEqual(seen.argv.slice(0, 2), ['-I', '-c']);
    assert.match(seen.argv[2], /sys\.version_info/);
    assert.match(seen.argv[2], /import ssl, email, smtplib/);
    // macOS may append its own text-encoding marker; nothing else is allowed.
    const keys = Object.keys(seen.env)
      .filter((key) => key !== '__CF_USER_TEXT_ENCODING')
      .sort();
    assert.deepEqual(keys, ['DEVELOPER_DIR', 'LANG', 'LC_ALL', 'PATH']);
    assert.equal(seen.env.PATH, directory);
    assert.equal(seen.env.DEVELOPER_DIR, '/Library/Developer/CommandLineTools');
    assert.equal(seen.env.SECRET_TOKEN, undefined);
    assert.equal(seen.env.PYTHONHOME, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a non-zero probe is unavailable, never a raw interpreter message', async () => {
  const directory = await fakeInterpreter({ exitCode: 3 });
  try {
    const module = await mailModule();
    await assert.rejects(
      async () => module.checkMailRuntime({ env: { PATH: directory }, scriptPath: submitScript }),
      isUnavailable,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a missing submitting script fails before any interpreter runs', async () => {
  const directory = await fakeInterpreter();
  try {
    const module = await mailModule();
    await assert.rejects(
      async () =>
        module.checkMailRuntime({
          env: { PATH: directory },
          scriptPath: join(directory, 'missing.py'),
        }),
      isUnavailable,
    );
    assert.equal(existsSync(join(directory, 'record.json')), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('serve and desk never announce ready when the mail-runtime preflight fails', async () => {
  for (const argv of [
    ['serve', '/abs/business'],
    ['desk', '/abs/business'],
  ]) {
    const lines: string[] = [];
    let started = 0;
    const code = await runCli(argv, {
      deps: {
        log: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
        checkMailRuntime: () => {
          throw new CliError('MAIL_RUNTIME_UNAVAILABLE');
        },
        startCapture: async () => {
          started += 1;
          return fakeInbox();
        },
        loadRuntime: async () => {
          started += 1;
          return { mailMode: 'capture' };
        },
        startRelay: async () => {
          started += 1;
          return { relay: {}, url: 'http://127.0.0.1:15861', close: async () => {} };
        },
        startInstance: async () => {
          started += 1;
          return { bridgeKey: 'k', close: async () => {} };
        },
        startGateway: async () => {
          started += 1;
          return { url: 'http://127.0.0.1:15860', core: { relay: {} }, close: async () => {} };
        },
        checkWebhookAuth: async () => {
          started += 1;
        },
        loadOperator: async () => ({
          dispatchDue: async () => {
            throw new CliError('STOP');
          },
        }),
        createRelay: () => ({ close: () => {} }),
        readInbox: async () => ({ messages: [] }),
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(lines, [JSON.stringify({ error: 'MAIL_RUNTIME_UNAVAILABLE' })]);
    assert.equal(started, 0);
  }
});
