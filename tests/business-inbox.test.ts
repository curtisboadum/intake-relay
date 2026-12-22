// Portable private-inbox addition: isolated loopback SMTP test inbox only.
// Reserved .test addresses, synthetic data, no provider, recipient, credential
// or live network access. Real SMTP bytes are sent over 127.0.0.1.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readInbox } from '../scripts/test_inbox.mjs';

const SCRIPT = resolve('scripts/test_inbox.mjs');
const CRLF = '\r\n';
// Matches the bounded message size of the inbox process.
const LIMIT = 256 * 1024;

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'intake-inbox-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

interface InboxProcess {
  child: ChildProcess;
  port: number;
  stdout: string[];
  stderr: string[];
}

async function startInbox(t: TestContext, directory: string): Promise<InboxProcess> {
  const child = spawn(process.execPath, [SCRIPT, directory, '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const listeners: Array<(line: string) => void> = [];
  let pending = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    pending += chunk;
    let index: number;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index).replace(/\r$/, '');
      pending = pending.slice(index + 1);
      stdout.push(line);
      for (const listener of [...listeners]) listener(line);
    }
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => stderr.push(chunk));

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
  });

  const ready = await new Promise<string>((resolveReady, rejectReady) => {
    const existing = stdout.find((line) => line.startsWith('READY '));
    if (existing) {
      resolveReady(existing);
      return;
    }
    const timer = setTimeout(() => {
      remove();
      rejectReady(new Error('inbox did not print READY'));
    }, 10_000);
    const listener = (line: string) => {
      if (!line.startsWith('READY ')) return;
      clearTimeout(timer);
      remove();
      resolveReady(line);
    };
    const remove = () => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    };
    listeners.push(listener);
  });

  const port = Number(ready.slice('READY '.length));
  assert.ok(Number.isInteger(port) && port > 0, `expected a bound port, got ${ready}`);
  return { child, port, stdout, stderr };
}

interface Reply {
  code: number;
  lines: string[];
}

interface SmtpClient {
  socket: Socket;
  response: () => Promise<Reply>;
  command: (line: string) => Promise<Reply>;
  write: (chunk: string) => void;
  data: (payload: string) => Promise<Reply>;
  close: () => void;
}

async function connect(port: number): Promise<SmtpClient> {
  const socket = createConnection({ host: '127.0.0.1', port });
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  let buffer = '';
  const queue: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  let ended: Error | null = null;

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf(CRLF)) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + CRLF.length);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
      else queue.push(line);
    }
  });
  const fail = (error: Error) => {
    ended = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('SMTP connection closed')));

  const readLine = (): Promise<string> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (ended) return Promise.reject(ended);
    return new Promise<string>((resolveLine, rejectLine) => {
      const timer = setTimeout(() => rejectLine(new Error('SMTP read timeout')), 5000);
      waiters.push({
        resolve: (line) => {
          clearTimeout(timer);
          resolveLine(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectLine(error);
        },
      });
    });
  };

  const response = async (): Promise<Reply> => {
    const first = await readLine();
    const match = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!match) throw new Error(`malformed SMTP reply: ${first}`);
    const code = Number(match[1]);
    const lines = [first];
    if (match[2] === '-') {
      for (;;) {
        const next = await readLine();
        lines.push(next);
        if (next.startsWith(`${code} `)) break;
      }
    }
    return { code, lines };
  };

  return {
    socket,
    response,
    command: (line) => {
      socket.write(line + CRLF);
      return response();
    },
    write: (chunk) => socket.write(chunk),
    data: (payload) => {
      socket.write(payload);
      return response();
    },
    close: () => socket.destroy(),
  };
}

interface DeliverOptions {
  from?: string;
  to?: string;
  fromHeader?: string;
  toHeader?: string;
  subject?: string;
  messageId?: string;
  body?: string;
  cte?: string;
  extraHeaders?: string[];
}

async function deliver(client: SmtpClient, options: DeliverOptions = {}): Promise<Reply> {
  const from = options.from ?? 'sender@example.test';
  const to = options.to ?? 'inbox@alderpine.test';
  const headers = [
    `From: ${options.fromHeader ?? from}`,
    `To: ${options.toHeader ?? to}`,
    `Subject: ${options.subject ?? 'Synthetic enquiry'}`,
    `Message-ID: ${options.messageId ?? `<${randomUUID()}@example.test>`}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
  ];
  if (options.cte) headers.push(`Content-Transfer-Encoding: ${options.cte}`);
  headers.push(...(options.extraHeaders ?? []));
  const rawLines = [...headers, '', ...(options.body ?? 'Synthetic body.').split(/\r?\n/)];
  const raw = rawLines.join(CRLF) + CRLF;

  const mail = await client.command(`MAIL FROM:<${from}> SIZE=${Buffer.byteLength(raw)}`);
  assert.equal(mail.code, 250, `MAIL rejected: ${mail.lines.join(' | ')}`);
  const rcpt = await client.command(`RCPT TO:<${to}>`);
  assert.equal(rcpt.code, 250, `RCPT rejected: ${rcpt.lines.join(' | ')}`);
  const data = await client.command('DATA');
  assert.equal(data.code, 354, `DATA rejected: ${data.lines.join(' | ')}`);
  const wire = rawLines.map((line) => (line.startsWith('.') ? `.${line}` : line)).join(CRLF) + CRLF + '.' + CRLF;
  return client.data(wire);
}

function rawMessage(headers: string[], body: string): Buffer {
  return Buffer.from([...headers, '', body].join(CRLF), 'utf8');
}

test('module import starts no inbox process and prints nothing', async () => {
  const moduleUrl = new URL('../scripts/test_inbox.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)});`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  child.stdout!.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(code, 0);
  assert.equal(Buffer.concat(chunks).toString('utf8'), '');
});

test('receives a real SMTP message and persists one private raw file', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);
  assert.equal((await client.command('EHLO synthetic.example.test')).code, 250);

  const result = await deliver(client, {
    subject: 'Boiler enquiry',
    messageId: '<synthetic-1@example.test>',
    body: 'Line one\n.leading dot\nLine three',
  });
  assert.equal(result.code, 250, `DATA rejected: ${result.lines.join(' | ')}`);

  const files = (await readdir(directory)).filter((name) => name.endsWith('.eml'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.eml$/);
  const info = await stat(join(directory, files[0]));
  assert.equal(info.mode & 0o777, 0o600);

  const raw = await readFile(join(directory, files[0]), 'utf8');
  assert.match(raw, /^\.leading dot$/m);
  assert.doesNotMatch(raw, /^\.\.leading dot$/m);

  const [message] = await readInbox(directory);
  assert.deepEqual(message, {
    from: 'sender@example.test',
    to: 'inbox@alderpine.test',
    subject: 'Boiler enquiry',
    body: 'Line one\r\n.leading dot\r\nLine three\r\n',
    messageId: '<synthetic-1@example.test>',
  });

  const second = await deliver(client, { subject: 'Second synthetic enquiry', messageId: '<synthetic-2@example.test>' });
  assert.equal(second.code, 250);
  const all = (await readdir(directory)).filter((name) => name.endsWith('.eml'));
  assert.equal(all.length, 2);
  assert.equal(new Set(all).size, 2);
  assert.equal(inbox.stdout.length, 1);
  assert.match(inbox.stdout[0], /^READY \d+$/);
});

test('decodes standard text/plain quoted-printable, base64 and UTF-8 bodies', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);
  assert.equal((await client.command('EHLO synthetic.example.test')).code, 250);

  assert.equal((await deliver(client, {
    subject: 'Quoted printable',
    messageId: '<qp@example.test>',
    cte: 'quoted-printable',
    body: 'Caf=C3=A9 quoted',
  })).code, 250);
  assert.equal((await deliver(client, {
    subject: 'Base64',
    messageId: '<b64@example.test>',
    cte: 'base64',
    body: Buffer.from('Base64 café ☕', 'utf8').toString('base64'),
  })).code, 250);

  const inboxMessages = await readInbox(directory);
  assert.equal(inboxMessages.length, 2);
  const bySubject = new Map(inboxMessages.map((message) => [message.subject, message]));
  assert.equal(bySubject.get('Quoted printable')!.body, 'Café quoted\r\n');
  assert.equal(bySubject.get('Base64')!.body, 'Base64 café ☕');
});

test('readInbox reads only bounded regular .eml files and sorts by arrival', async (t) => {
  const directory = await tempDir(t);
  const older = join(directory, 'older.eml');
  const newer = join(directory, 'newer.eml');
  await writeFile(older, rawMessage(['Subject: Older', 'From: sender@example.test', 'To: inbox@alderpine.test'], 'old'));
  await writeFile(newer, rawMessage(['Subject: Newer', 'From: sender@example.test', 'To: inbox@alderpine.test'], 'new'));
  await utimes(older, new Date(1000), new Date(1000));
  await utimes(newer, new Date(2000), new Date(2000));
  await writeFile(join(directory, 'notes.txt'), 'not mail');
  await mkdir(join(directory, 'nested.eml'));
  await symlink(older, join(directory, 'link.eml'));
  await writeFile(join(directory, 'huge.eml'), Buffer.alloc(LIMIT + 70_000, 0x61));

  const messages = await readInbox(directory);
  assert.deepEqual(messages.map((message) => message.subject), ['Older', 'Newer']);
});

test('readInbox decodes simple RFC2047 headers and an 8bit UTF-8 body', async (t) => {
  const directory = await tempDir(t);
  await writeFile(join(directory, 'message.eml'), rawMessage([
    'From: =?UTF-8?B?Sm9yZGFuIE1pbGVz?= <jordan.miles@example.test>',
    'To: =?UTF-8?Q?Inbox_Team?= <inbox@alderpine.test>',
    'Subject: =?UTF-8?Q?Caf=C3=A9_=E2=98=95?=',
    'Message-ID: <synthetic-header@example.test>',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ], 'Café ☕\r\nSecond line'));

  const [message] = await readInbox(directory);
  assert.equal(message.from, 'Jordan Miles <jordan.miles@example.test>');
  assert.equal(message.to, 'Inbox Team <inbox@alderpine.test>');
  assert.equal(message.subject, 'Café ☕');
  assert.equal(message.messageId, '<synthetic-header@example.test>');
  assert.equal(message.body, 'Café ☕\r\nSecond line');
});

test('SMTP order, single .test recipient and address validation are enforced', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);

  assert.equal((await client.command('RCPT TO:<inbox@alderpine.test>')).code, 503);
  assert.equal((await client.command('EHLO synthetic.example.test')).code, 250);
  assert.equal((await client.command('MAIL FROM:<sender@outside.example>')).code, 550);
  assert.equal((await client.command('MAIL FROM:<sender@example.test>')).code, 250);
  assert.equal((await client.command('MAIL FROM:<other@example.test>')).code, 503);
  assert.equal((await client.command('RCPT TO:<inbox@outside.example>')).code, 550);
  assert.equal((await client.command('RCPT TO:<inbox@alderpine.test>')).code, 250);
  assert.equal((await client.command('RCPT TO:<second@alderpine.test>')).code, 503);
  assert.equal((await client.command('DATA')).code, 354);
  assert.equal((await client.data(`Subject: synthetic${CRLF}${CRLF}.${CRLF}`)).code, 250);
});

test('AUTH, STARTTLS, SMTPUTF8 and oversize declarations are refused', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);
  assert.equal((await client.command('EHLO synthetic.example.test')).code, 250);

  assert.equal((await client.command('AUTH PLAIN AGp1c3Q=')).code, 502);
  assert.equal((await client.command('STARTTLS')).code, 502);
  assert.equal((await client.command('MAIL FROM:<sender@example.test> SMTPUTF8')).code, 555);
  assert.equal((await client.command(`MAIL FROM:<sender@example.test> SIZE=${LIMIT + 1}`)).code, 552);
});

test('bare LF and bare CR are protocol errors and save nothing', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);

  const bareLf = await connect(inbox.port);
  assert.equal((await bareLf.response()).code, 220);
  bareLf.write('NOOP\n');
  assert.equal((await bareLf.response()).code, 500);
  bareLf.close();

  const bareCr = await connect(inbox.port);
  assert.equal((await bareCr.response()).code, 220);
  assert.equal((await bareCr.command('EHLO synthetic.example.test')).code, 250);
  assert.equal((await bareCr.command('MAIL FROM:<sender@example.test>')).code, 250);
  assert.equal((await bareCr.command('RCPT TO:<inbox@alderpine.test>')).code, 250);
  assert.equal((await bareCr.command('DATA')).code, 354);
  bareCr.write(`Subject: synthetic\rX: invalid${CRLF}.${CRLF}`);
  assert.equal((await bareCr.response()).code, 500);
  bareCr.close();

  assert.deepEqual(await readInbox(directory), []);
});

test('RSET clears the transaction while NOOP and QUIT stay valid', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);
  assert.equal((await client.command('HELO synthetic.example.test')).code, 250);
  assert.equal((await client.command('MAIL FROM:<sender@example.test>')).code, 250);
  assert.equal((await client.command('RCPT TO:<inbox@alderpine.test>')).code, 250);
  assert.equal((await client.command('RSET')).code, 250);
  assert.equal((await client.command('DATA')).code, 503);
  assert.equal((await client.command('NOOP')).code, 250);
  assert.equal((await client.command('QUIT')).code, 221);
});

test('a message that exceeds the DATA limit is refused and not saved', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const client = await connect(inbox.port);
  t.after(() => client.close());
  assert.equal((await client.response()).code, 220);
  assert.equal((await client.command('EHLO synthetic.example.test')).code, 250);
  assert.equal((await client.command('MAIL FROM:<sender@example.test>')).code, 250);
  assert.equal((await client.command('RCPT TO:<inbox@alderpine.test>')).code, 250);
  assert.equal((await client.command('DATA')).code, 354);
  const oversized = await client.data(`Subject: big${CRLF}${CRLF}${'x'.repeat(LIMIT + 10)}${CRLF}.${CRLF}`);
  assert.equal(oversized.code, 552);
  assert.deepEqual(await readInbox(directory), []);
});

test('SIGTERM stops the inbox cleanly with no temporary files', async (t) => {
  const directory = await tempDir(t);
  const inbox = await startInbox(t, directory);
  const exit = once(inbox.child, 'exit');
  inbox.child.kill('SIGTERM');
  const [code, signal] = await exit;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith('.tmp-')), []);
});
