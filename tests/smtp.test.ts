import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createSmtpTransport,
  type SmtpJob,
  type SmtpTransportOptions,
} from '../src/adapters/smtp.ts';
import * as smtpModule from '../src/adapters/smtp.ts';

const testDirectory = dirname(fileURLToPath(import.meta.url));
const serverScript = join(testDirectory, 'helpers', 'smtp_test_server.py');

type Behavior =
  | 'accept'
  | 'tempfail'
  | 'permfail'
  | 'drop-after-data'
  | 'accept-then-drop'
  | 'hang-after-data';

interface CapturedMessage {
  mail_from: string;
  rcpt_to: string[];
  data: string;
}

interface Capture {
  messages: CapturedMessage[];
  auth_attempted: boolean;
  commands: string[];
}

interface TestServer {
  port: number;
  readCapture(): Capture;
  stop(): Promise<void>;
}

function startServer(behavior: Behavior = 'accept'): Promise<TestServer> {
  const directory = mkdtempSync(join(tmpdir(), 'intake-smtp-test-'));
  const capturePath = join(directory, 'capture.json');
  const child = spawn(
    'python3',
    ['-I', serverScript, '--capture', capturePath, '--behavior', behavior],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const port = new Promise<number>((resolve, reject) => {
    let output = '';
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const timer = setTimeout(
      () => fail(new Error('SMTP test server did not start in time')),
      5000,
    );
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      const newline = output.indexOf('\n');
      if (newline === -1 || settled) return;
      try {
        const parsed = JSON.parse(output.slice(0, newline)) as { port?: number };
        if (typeof parsed.port !== 'number') throw new Error('missing port');
        settled = true;
        clearTimeout(timer);
        resolve(parsed.port);
      } catch (error) {
        fail(error as Error);
      }
    });
    child.once('exit', () =>
      fail(new Error('SMTP test server exited before reporting a port')),
    );
  });

  return port.then(
    (resolvedPort) => ({
      port: resolvedPort,
      readCapture(): Capture {
        try {
          return JSON.parse(readFileSync(capturePath, 'utf8')) as Capture;
        } catch {
          return { messages: [], auth_attempted: false, commands: [] };
        }
      },
      async stop(): Promise<void> {
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) {
            resolve();
            return;
          }
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
        });
        rmSync(directory, { recursive: true, force: true });
      },
    }),
    (error: Error) => {
      child.kill('SIGTERM');
      rmSync(directory, { recursive: true, force: true });
      throw error;
    },
  );
}

function captureOptions(
  server: TestServer,
  overrides: Partial<SmtpTransportOptions> = {},
): SmtpTransportOptions {
  return {
    mode: 'capture',
    host: '127.0.0.1',
    port: server.port,
    from: 'relay@intake.test',
    subject: 'Your enquiry',
    recipient: (intakeId) =>
      intakeId === 'intake-2'
        ? 'sam.rivera@example.test'
        : 'jordan.miles@example.test',
    ...overrides,
  };
}

function job(overrides: Partial<SmtpJob> = {}): SmtpJob {
  return {
    outbox_id: 'outbox-0001',
    intake_id: 'intake-1',
    destination: 'smtp',
    mode: 'capture',
    payload: { reply: 'Thank you for your enquiry.' },
    ...overrides,
  };
}

function messageId(data: string): string | undefined {
  return /^Message-ID: (<[^>]+>)$/m.exec(data)?.[1];
}

const submitScript = join(testDirectory, '..', 'scripts', 'submit_mail.py');

const PYTHON_GATE_DRIVER = String.raw`
import importlib.util
import json
import sys
from unittest import mock

spec = importlib.util.spec_from_file_location("submit_mail", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

statuses = []


def record(status):
    statuses.append(status)


module.emit = record


def blocked(*args, **kwargs):
    raise OSError("network blocked by test")


client = mock.Mock(side_effect=blocked)
with mock.patch.object(module.smtplib, "SMTP_SSL", client), \
        mock.patch.object(module.smtplib, "SMTP", client), \
        mock.patch.object(module.socket, "create_connection",
                          side_effect=blocked):
    try:
        module.main()
    except BaseException as exc:
        statuses.append("exception:" + type(exc).__name__)

policy = {
    "TEST_MODE": "0",
    "DRY_RUN": "0",
    "ALLOW_LIVE_SEND": "1",
    "SMTP_ALLOWED_HOST": "mail.example.org",
}


def gate(overrides=None, host="mail.example.org"):
    environment = dict(policy)
    for key, value in (overrides or {}).items():
        if value is None:
            environment.pop(key, None)
        else:
            environment[key] = value
    predicate = getattr(module, "environment_allows", None)
    if predicate is None:
        return "missing"
    return predicate(environment, host)


gates = {
    "complete": gate(),
    "missing_TEST_MODE": gate({"TEST_MODE": None}),
    "TEST_MODE_not_0": gate({"TEST_MODE": "1"}),
    "missing_DRY_RUN": gate({"DRY_RUN": None}),
    "DRY_RUN_not_0": gate({"DRY_RUN": "1"}),
    "missing_ALLOW_LIVE_SEND": gate({"ALLOW_LIVE_SEND": None}),
    "ALLOW_LIVE_SEND_not_1": gate({"ALLOW_LIVE_SEND": "0"}),
    "CI_present": gate({"CI": "1"}),
    "host_mismatch": gate(host="other.example.org"),
}
pre_data_timeout = module.exchange(
    lambda argument: (_ for _ in ()).throw(TimeoutError()), None
)
print(json.dumps({
    "statuses": statuses,
    "calls": client.call_count,
    "gates": gates,
    "pre_data_timeout": pre_data_timeout,
}))
`;

interface GateRun {
  statuses: string[];
  calls: number;
  gates: Record<string, boolean | string>;
  pre_data_timeout: string | null;
}

function runSubmitGates(config: Record<string, unknown>): GateRun {
  // Only inert, non-gate values are propagated. No TEST_MODE, DRY_RUN,
  // ALLOW_LIVE_SEND, SMTP_ALLOWED_HOST or CI ever reaches the child.
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
  };
  for (const key of ['DEVELOPER_DIR', 'TMPDIR'] as const) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  const result = spawnSync(
    'python3',
    ['-I', '-c', PYTHON_GATE_DRIVER, submitScript],
    {
      input: JSON.stringify(config),
      encoding: 'utf8',
      timeout: 10_000,
      env: environment,
    },
  );
  assert.equal(
    result.status,
    0,
    `python gate driver failed: ${result.stderr}${
      result.error ? String(result.error) : ''
    }`,
  );
  const lines = (result.stdout ?? '').trim().split(/\r?\n/);
  const summary = lines.at(-1);
  assert.ok(summary, 'gate driver produced a summary');
  return JSON.parse(summary) as GateRun;
}

const gateConfig: Record<string, unknown> = {
  mode: 'smtp',
  host: 'mail.example.org',
  port: 465,
  from: 'relay@example.org',
  to: 'person@example.org',
  subject: 'Your enquiry',
  body: 'Thank you for your enquiry.',
  outbox_id: 'outbox-gate-0001',
  username: 'fixture-user-7c1d',
  password: randomUUID(),
  timeout_seconds: 5,
};

type Policy = Record<string, string | undefined>;

interface SmtpPolicyExports {
  smtpEnvironmentAllows?: (environment: Policy, host: string) => boolean;
  isSmtpHostAllowed?: (host: string) => boolean;
}

const policyExports = smtpModule as unknown as SmtpPolicyExports;

function environmentAllows(environment: Policy, host: string): boolean {
  assert.equal(
    typeof policyExports.smtpEnvironmentAllows,
    'function',
    'smtpEnvironmentAllows is exported',
  );
  return policyExports.smtpEnvironmentAllows!(environment, host);
}

function hostAllowed(host: string): boolean {
  assert.equal(
    typeof policyExports.isSmtpHostAllowed,
    'function',
    'isSmtpHostAllowed is exported',
  );
  return policyExports.isSmtpHostAllowed!(host);
}

function without(environment: Policy, key: string): Policy {
  const copy = { ...environment };
  delete copy[key];
  return copy;
}

test('capture mode completes a real SMTP roundtrip over loopback', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const transport = createSmtpTransport(captureOptions(server));

  assert.equal(transport(job()), 'success');

  const capture = server.readCapture();
  assert.equal(capture.messages.length, 1);
  assert.equal(capture.auth_attempted, false);

  const helloIndex = capture.commands.findIndex((command) =>
    /^(?:EHLO|HELO)\b/i.test(command),
  );
  const mailIndex = capture.commands.findIndex((command) =>
    /^MAIL FROM:/i.test(command),
  );
  assert.ok(helloIndex >= 0, 'client greeted the server');
  assert.ok(
    mailIndex > helloIndex,
    `MAIL must follow EHLO/HELO: ${capture.commands.join(' | ')}`,
  );

  const [message] = capture.messages;
  assert.equal(message.mail_from, 'relay@intake.test');
  assert.deepEqual(message.rcpt_to, ['jordan.miles@example.test']);
  assert.match(message.data, /^From: relay@intake\.test$/m);
  assert.match(message.data, /^To: jordan\.miles@example\.test$/m);
  assert.match(message.data, /^Subject: Your enquiry$/m);
  assert.match(message.data, /^Content-Type: text\/plain; charset="utf-8"$/m);
  assert.match(
    message.data,
    /^Message-ID: <intake-relay\.[0-9a-f]{32}@intake\.test>$/m,
  );
  assert.match(message.data, /Thank you for your enquiry\./);
});

test('message id is derived from the outbox id and stable across sends', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const transport = createSmtpTransport(captureOptions(server));

  assert.equal(transport(job()), 'success');
  assert.equal(transport(job()), 'success');
  assert.equal(transport(job({ outbox_id: 'outbox-0002' })), 'success');

  const ids = server
    .readCapture()
    .messages.map((message) => messageId(message.data));
  assert.equal(ids.length, 3);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[0], ids[2]);
  assert.match(ids[0] ?? '', /^<intake-relay\.[0-9a-f]{32}@intake\.test>$/);
});

test('recipient is resolved from the persisted intake, not the job payload', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const transport = createSmtpTransport(captureOptions(server));

  assert.equal(transport(job()), 'success');
  assert.equal(transport(job({ intake_id: 'intake-2' })), 'success');
  const overridden = {
    ...job({ outbox_id: 'outbox-0003' }),
    payload: { reply: 'Injected', to: 'attacker@evil.test' },
  } as unknown as SmtpJob;
  assert.equal(transport(overridden), 'success');

  assert.deepEqual(
    server.readCapture().messages.map((message) => message.rcpt_to),
    [
      ['jordan.miles@example.test'],
      ['sam.rivera@example.test'],
      ['jordan.miles@example.test'],
    ],
  );
});

test('unsafe addresses, headers and oversized replies are rejected before network', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const injectedRecipient = createSmtpTransport(
    captureOptions(server, {
      recipient: () => 'jordan.miles@example.test\r\nBcc: attacker@evil.test',
    }),
  );
  assert.equal(injectedRecipient(job()), 'fatal');

  const injectedSubject = createSmtpTransport(
    captureOptions(server, {
      subject: 'Enquiry\r\nBcc: attacker@evil.test',
    }),
  );
  assert.equal(injectedSubject(job()), 'fatal');

  const oversizedReply = createSmtpTransport(captureOptions(server));
  assert.equal(
    oversizedReply(job({ payload: { reply: 'x'.repeat(64 * 1024 + 1) } })),
    'fatal',
  );

  assert.equal(server.readCapture().messages.length, 0);
});

test('capture mode only accepts loopback, high ports and .test domains', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const cases: Array<[string, Partial<SmtpTransportOptions>]> = [
    ['non-loopback host', { host: 'localhost' }],
    ['privileged port', { port: 25 }],
    ['sender outside .test', { from: 'relay@intake.example' }],
    ['recipient outside .test', { recipient: () => 'person@example.org' }],
  ];
  for (const [label, overrides] of cases) {
    const transport = createSmtpTransport(captureOptions(server, overrides));
    assert.equal(transport(job()), 'fatal', label);
  }
  assert.equal(server.readCapture().messages.length, 0);
});

test('capture mode never authenticates, even when credentials are supplied', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const transport = createSmtpTransport(
    captureOptions(server, {
      username: 'fixture-user-9a2c',
      password: randomUUID(),
    }),
  );

  assert.equal(transport(job()), 'fatal');
  assert.equal(server.readCapture().messages.length, 0);
  assert.equal(server.readCapture().auth_attempted, false);
});

test('temporary 4xx rejection is retryable', async (t) => {
  const server = await startServer('tempfail');
  t.after(() => server.stop());
  assert.equal(createSmtpTransport(captureOptions(server))(job()), 'retryable');
});

test('permanent 5xx rejection is fatal', async (t) => {
  const server = await startServer('permfail');
  t.after(() => server.stop());
  assert.equal(createSmtpTransport(captureOptions(server))(job()), 'fatal');
});

test('loss of the connection after DATA is timeout so the job is not resent', async (t) => {
  const server = await startServer('drop-after-data');
  t.after(() => server.stop());
  assert.equal(createSmtpTransport(captureOptions(server))(job()), 'timeout');
});

test('a peer that drops after 250 DATA is still a success', async (t) => {
  const server = await startServer('accept-then-drop');
  t.after(() => server.stop());
  assert.equal(createSmtpTransport(captureOptions(server))(job()), 'success');
});

test('success is reported before a short QUIT wait', async (t) => {
  const server = await startServer('hang-after-data');
  t.after(() => server.stop());
  const started = Date.now();
  assert.equal(createSmtpTransport(captureOptions(server))(job()), 'success');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `QUIT wait stayed short (${elapsed}ms)`);
});

test('test server refuses MAIL before EHLO/HELO', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const dialogue = await new Promise<string>((resolve, reject) => {
    const socket = connect(server.port, '127.0.0.1');
    let received = '';
    let sentMail = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no 503 refusal: ${received}`));
    }, 3000);
    timer.unref();
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (!sentMail && received.includes('220 ')) {
        sentMail = true;
        socket.write('MAIL FROM:<relay@intake.test>\r\n');
      }
      if (received.includes('503 ')) {
        clearTimeout(timer);
        socket.end('QUIT\r\n');
        resolve(received);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  assert.match(dialogue, /503 5\.5\.1 Say hello first/);
});

test('non-ASCII subject is accepted and encoded as RFC 2047', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const subject = 'We’ve received your enquiry';
  const transport = createSmtpTransport(captureOptions(server, { subject }));

  assert.equal(transport(job()), 'success');

  const [message] = server.readCapture().messages;
  const headerBlock = message.data.split(/\r?\n\r?\n/)[0];
  const subjectLine = /^Subject: (.*)$/m.exec(message.data)?.[1] ?? '';
  assert.match(subjectLine, /=\?utf-8\?[qb]\?[^?]+\?=/i);
  assert.match(subjectLine, /received your enquiry$/);
  assert.ok(
    /^[\x20-\x7e]*$/.test(subjectLine),
    'subject header is pure ASCII on the wire',
  );
  assert.doesNotMatch(subjectLine, /\u2019/);
  assert.doesNotMatch(
    headerBlock,
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/,
  );
});

test('control characters in the subject are rejected', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  for (const subject of ['Enquiry\u0000hidden', 'Enquiry\u009b31m']) {
    assert.equal(
      createSmtpTransport(captureOptions(server, { subject }))(job()),
      'fatal',
      JSON.stringify(subject),
    );
  }
  assert.equal(server.readCapture().messages.length, 0);
});

test('sender and recipient local parts are capped at 64 characters', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const local64 = 'a'.repeat(64);
  const local65 = 'a'.repeat(65);

  assert.equal(
    createSmtpTransport(
      captureOptions(server, { from: `${local64}@intake.test` }),
    )(job()),
    'success',
  );
  assert.equal(
    createSmtpTransport(
      captureOptions(server, { from: `${local65}@intake.test` }),
    )(job()),
    'fatal',
  );
  assert.equal(
    createSmtpTransport(
      captureOptions(server, {
        recipient: () => `${local65}@example.test`,
      }),
    )(job()),
    'fatal',
  );
  assert.equal(server.readCapture().messages.length, 1);
});

test('direct smtp submission refuses to run without real environment gates', () => {
  const run = runSubmitGates(gateConfig);
  assert.deepEqual(run.statuses, ['fatal']);
  assert.equal(run.calls, 0, 'no network client was constructed');
});

test('the pure Python environment policy covers every mode flag', () => {
  const run = runSubmitGates(gateConfig);
  assert.deepEqual(run.gates, {
    complete: true,
    missing_TEST_MODE: false,
    TEST_MODE_not_0: false,
    missing_DRY_RUN: false,
    DRY_RUN_not_0: false,
    missing_ALLOW_LIVE_SEND: false,
    ALLOW_LIVE_SEND_not_1: false,
    CI_present: false,
    host_mismatch: false,
  });
});

test('a pre-DATA socket timeout is retryable, not unknown', () => {
  const run = runSubmitGates(gateConfig);
  assert.equal(run.pre_data_timeout, 'retryable');
});

test('wrong mode or destination is rejected before network', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const transport = createSmtpTransport(captureOptions(server));

  assert.equal(transport(job({ mode: 'smtp' })), 'fatal');
  assert.equal(
    transport({ ...job(), destination: 'email' } as unknown as SmtpJob),
    'fatal',
  );
  assert.equal(server.readCapture().messages.length, 0);
});

test('smtp environment policy is pure and rejects every missing or unsafe gate', () => {
  const policy: Policy = {
    TEST_MODE: '0',
    DRY_RUN: '0',
    ALLOW_LIVE_SEND: '1',
    SMTP_ALLOWED_HOST: 'mail.example.org',
  };
  assert.equal(environmentAllows(policy, 'mail.example.org'), true);
  for (const key of [
    'TEST_MODE',
    'DRY_RUN',
    'ALLOW_LIVE_SEND',
    'SMTP_ALLOWED_HOST',
  ]) {
    assert.equal(
      environmentAllows(without(policy, key), 'mail.example.org'),
      false,
      `missing ${key}`,
    );
  }
  assert.equal(
    environmentAllows({ ...policy, TEST_MODE: '1' }, 'mail.example.org'),
    false,
  );
  assert.equal(
    environmentAllows({ ...policy, DRY_RUN: '1' }, 'mail.example.org'),
    false,
  );
  assert.equal(
    environmentAllows({ ...policy, ALLOW_LIVE_SEND: '0' }, 'mail.example.org'),
    false,
  );
  assert.equal(
    environmentAllows({ ...policy, CI: '1' }, 'mail.example.org'),
    false,
  );
  assert.equal(environmentAllows(policy, 'other.example.org'), false);
});

test('smtp host policy rejects loopback, reserved and malformed hosts', () => {
  for (const host of [
    '127.0.0.1',
    'localhost',
    'mail.intake.test',
    'mail.example.org:465',
    '[::1]',
  ]) {
    assert.equal(hostAllowed(host), false, host);
  }
  assert.equal(hostAllowed('mail.example.org'), true);
});
