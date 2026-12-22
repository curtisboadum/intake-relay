// Isolated loopback SMTP test inbox for the private single-business service.
//
// Usage: node scripts/test_inbox.mjs /absolute/existing/maildir <port>
//   port 0 binds an ephemeral port, otherwise a numeric port is used.
//
// It listens only on literal 127.0.0.1, accepts reserved .test addresses and
// performs no outbound connections. Received raw RFC822 messages are stored as
// atomic, private <uuid>.eml files. No credentials, TLS, AUTH or relay.
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { access, link, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_COMMAND_BYTES = 1024;
const MAX_CONNECTIONS = 16;
const IDLE_TIMEOUT_MS = 30_000;
const MAX_FILE_BYTES = MAX_MESSAGE_BYTES + 64 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

// ---------------------------------------------------------------------------
// Maildir reader
// ---------------------------------------------------------------------------

/**
 * Read the bounded, regular .eml files in a directory.
 * Symlinks, subdirectories, other extensions and oversized files are ignored.
 * Messages are returned oldest first by file arrival (mtime).
 *
 * @param {string} directory
 * @returns {Promise<Array<{from: string, to: string, subject: string, body: string, messageId: string}>>}
 */
export async function readInbox(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const messages = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.eml')) continue;
    const file = path.join(directory, entry.name);
    let handle;
    try {
      // O_NOFOLLOW closes the window where a directory entry is swapped for a
      // symlink between the readdir check and the open.
      handle = await open(file, READ_FLAGS);
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      const raw = await handle.readFile();
      if (raw.length > MAX_FILE_BYTES) continue;
      messages.push({ arrival: info.mtimeMs, name: entry.name, ...parseMessage(raw) });
    } catch {
      continue;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
  messages.sort((a, b) => a.arrival - b.arrival || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return messages.map(({ arrival, name, ...message }) => message);
}

function parseMessage(raw) {
  const { headerText, body } = splitMessage(raw);
  const headers = parseHeaders(headerText);
  const part = parsePart(headers, body);
  return {
    from: decodeHeaderValue(firstHeader(headers, 'from')),
    to: decodeHeaderValue(firstHeader(headers, 'to')),
    subject: decodeHeaderValue(firstHeader(headers, 'subject')),
    body: extractText(part) ?? '',
    messageId: decodeHeaderValue(firstHeader(headers, 'message-id')).trim(),
  };
}

function splitMessage(raw) {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) {
      return { headerText: raw.subarray(0, i).toString('utf8'), body: raw.subarray(i + 4) };
    }
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) {
      return { headerText: raw.subarray(0, i).toString('utf8'), body: raw.subarray(i + 2) };
    }
  }
  return { headerText: raw.toString('utf8'), body: Buffer.alloc(0) };
}

function parseHeaders(text) {
  const headers = new Map();
  const unfolded = text.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    if (!line || /^[ \t]/.test(line)) continue;
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    const existing = headers.get(name);
    if (existing) existing.push(value);
    else headers.set(name, [value]);
  }
  return headers;
}

function firstHeader(headers, name) {
  return headers.get(name)?.[0] ?? '';
}

function parsePart(headers, body) {
  const contentType = parseContentType(firstHeader(headers, 'content-type') || 'text/plain');
  const transferEncoding = firstHeader(headers, 'content-transfer-encoding').trim().toLowerCase();
  const decoded = decodeTransfer(body, transferEncoding);
  const disposition = parseContentType(firstHeader(headers, 'content-disposition') || '').type;
  if (contentType.type.startsWith('multipart/') && contentType.params.boundary) {
    const children = splitMultipart(decoded, contentType.params.boundary).map((rawPart) => {
      const split = splitMessage(rawPart);
      return parsePart(parseHeaders(split.headerText), split.body);
    });
    return { type: contentType.type, params: contentType.params, disposition, children };
  }
  return { type: contentType.type, params: contentType.params, disposition, body: decoded };
}

function extractText(part) {
  if (part.children) {
    for (const child of part.children) {
      const text = extractText(child);
      if (text !== null) return text;
    }
    return '';
  }
  if (part.disposition === 'attachment') return null;
  if (part.type === 'text/plain' || part.type.startsWith('text/')) {
    return decodeText(part.body, part.params.charset || 'utf-8');
  }
  return null;
}

function parseContentType(value) {
  const [rawType, ...pieces] = String(value).split(';');
  const params = {};
  for (const piece of pieces) {
    const match = /^\s*([^=\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))\s*$/.exec(piece);
    if (!match) continue;
    params[match[1].toLowerCase()] = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3].trim();
  }
  return { type: rawType.trim().toLowerCase() || 'text/plain', params };
}

function splitMultipart(body, boundary) {
  const marker = `--${boundary}`;
  const lines = body.toString('latin1').split(/\r?\n/);
  const parts = [];
  let current = null;
  for (const line of lines) {
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed === marker || trimmed === `${marker}--`) {
      if (current !== null) parts.push(current.join('\r\n'));
      if (trimmed === `${marker}--`) {
        current = null;
        break;
      }
      current = [];
      continue;
    }
    if (current !== null) current.push(line);
  }
  if (current !== null && current.length) parts.push(current.join('\r\n'));
  return parts.map((part) => Buffer.from(part, 'latin1'));
}

function decodeTransfer(body, encoding) {
  if (encoding === 'base64') {
    return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  }
  if (encoding === 'quoted-printable') {
    const text = body.toString('latin1').replace(/=\r?\n/g, '');
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
        bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(text.charCodeAt(i) & 0xff);
      }
    }
    return Buffer.from(bytes);
  }
  return body;
}

function decodeText(buffer, charset) {
  const label = String(charset || 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function decodeHeaderValue(value) {
  if (!value) return '';
  // Adjacent encoded words separated by folding whitespace concatenate.
  return value.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (whole, charset, encoding, data) => {
      try {
        const bytes = encoding.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQ(data);
        return decodeText(bytes, charset);
      } catch {
        return whole;
      }
    },
  );
}

function decodeQ(value) {
  const text = value
    .replace(/_/g, ' ')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(text, 'latin1');
}

// ---------------------------------------------------------------------------
// SMTP inbox
// ---------------------------------------------------------------------------

function validAddress(address) {
  if (!address || address.length > 254) return false;
  if (!/^[^@\s<>]+@[^@\s<>]+$/.test(address)) return false;
  const [local, domain] = address.split('@');
  if (!local || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.test$/i.test(domain);
}

function parsePath(text) {
  const match = /^<([^<>]*)>(?:\s+(.*))?$/.exec(text.trim());
  if (!match) return null;
  return { address: match[1], params: match[2] ? match[2].split(/\s+/).filter(Boolean) : [] };
}

function takeLine(buffer) {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) {
      if (i === 0 || buffer[i - 1] !== 0x0d) return { error: 'bare LF' };
      return { line: buffer.subarray(0, i - 1), rest: buffer.subarray(i + 1) };
    }
    if (buffer[i] === 0x0d) {
      if (i + 1 >= buffer.length) return { line: null, rest: buffer };
      if (buffer[i + 1] !== 0x0a) return { error: 'bare CR' };
      return { line: buffer.subarray(0, i), rest: buffer.subarray(i + 2) };
    }
  }
  return { line: null, rest: buffer };
}

function handleConnection(socket, directory) {
  socket.on('error', () => {});
  socket.setTimeout(IDLE_TIMEOUT_MS, () => {
    if (!socket.destroyed) socket.end('421 4.4.2 Idle timeout\r\n');
  });

  let buffer = Buffer.alloc(0);
  let mode = 'command';
  let greeted = false;
  let mailFrom = null;
  let rcptTo = null;
  let dataChunks = [];
  let dataBytes = 0;
  let overflow = false;
  let discarded = 0;
  let busy = false;
  let closed = false;

  socket.on('close', () => {
    closed = true;
  });

  const reply = (text) => {
    if (!socket.destroyed) socket.write(text + '\r\n');
  };

  const resetTransaction = () => {
    mode = 'command';
    mailFrom = null;
    rcptTo = null;
    dataChunks = [];
    dataBytes = 0;
    overflow = false;
    discarded = 0;
  };

  const protocolError = (reason) => {
    reply(`500 5.5.2 Invalid line ending: ${reason}`);
    socket.destroy();
  };

  const finishData = async () => {
    busy = true;
    mode = 'command';
    const raw = Buffer.concat(dataChunks);
    try {
      const id = await saveMessage(directory, raw);
      reply(`250 2.0.0 Accepted ${id}`);
    } catch {
      reply('451 4.3.0 Local error in processing');
    } finally {
      resetTransaction();
      busy = false;
      processBuffer();
    }
  };

  const handleDataLine = (original) => {
    let line = original;
    if (line[0] === 0x2e) {
      if (line.length === 1) {
        if (overflow) {
          resetTransaction();
          reply('552 5.3.4 Message exceeds fixed maximum size');
          return;
        }
        void finishData();
        return;
      }
      line = line.subarray(1); // dot unstuffing
    }
    if (overflow) {
      discarded += line.length + 2;
      if (discarded > MAX_MESSAGE_BYTES) {
        resetTransaction();
        reply('552 5.3.4 Message exceeds fixed maximum size');
        socket.destroy();
      }
      return;
    }
    if (dataBytes + line.length + 2 > MAX_MESSAGE_BYTES) {
      overflow = true;
      dataChunks = [];
      return;
    }
    dataChunks.push(line, Buffer.from('\r\n'));
    dataBytes += line.length + 2;
  };

  const handleCommandLine = (lineBuffer) => {
    const line = lineBuffer.toString('latin1');
    if (line.length > MAX_COMMAND_BYTES) {
      reply('500 5.5.2 Command line too long');
      socket.destroy();
      return;
    }
    const match = /^([A-Za-z]+)(?:[ \t]+(.*))?$/.exec(line);
    if (!match) {
      reply('500 5.5.2 Syntax error');
      return;
    }
    const verb = match[1].toUpperCase();
    const rest = (match[2] ?? '').trim();

    switch (verb) {
      case 'EHLO':
        greeted = true;
        resetTransaction();
        socket.write(`250-${HOST}\r\n250 SIZE ${MAX_MESSAGE_BYTES}\r\n`);
        return;
      case 'HELO':
        greeted = true;
        resetTransaction();
        reply(`250 ${HOST}`);
        return;
      case 'MAIL': {
        if (!greeted) return reply('503 5.5.1 Send HELO/EHLO first');
        if (mailFrom !== null) return reply('503 5.5.1 Nested MAIL command');
        const pathMatch = /^FROM:\s*(.*)$/i.exec(rest);
        if (!pathMatch) return reply('501 5.5.4 Syntax: MAIL FROM:<address>');
        const parsed = parsePath(pathMatch[1]);
        if (!parsed) return reply('501 5.5.4 Malformed sender path');
        if (!validAddress(parsed.address)) return reply('550 5.1.7 Sender must be a .test address');
        for (const param of parsed.params) {
          const [key, value] = param.split('=');
          if (key.toUpperCase() !== 'SIZE' || value === undefined) {
            return reply('555 5.5.4 Unsupported MAIL parameter');
          }
          const size = Number(value);
          if (!Number.isSafeInteger(size) || size < 0) return reply('501 5.5.4 Invalid SIZE');
          if (size > MAX_MESSAGE_BYTES) return reply(`552 5.3.4 Message size exceeds ${MAX_MESSAGE_BYTES}`);
        }
        mailFrom = parsed.address;
        return reply('250 2.1.0 Sender ok');
      }
      case 'RCPT': {
        if (!greeted || mailFrom === null) return reply('503 5.5.1 Need MAIL command first');
        if (rcptTo !== null) return reply('503 5.5.1 Only one recipient is accepted');
        const pathMatch = /^TO:\s*(.*)$/i.exec(rest);
        if (!pathMatch) return reply('501 5.5.4 Syntax: RCPT TO:<address>');
        const parsed = parsePath(pathMatch[1]);
        if (!parsed) return reply('501 5.5.4 Malformed recipient path');
        if (parsed.params.length) return reply('555 5.5.4 Unsupported RCPT parameter');
        if (!validAddress(parsed.address)) return reply('550 5.1.3 Recipient must be a .test address');
        rcptTo = parsed.address;
        return reply('250 2.1.5 Recipient ok');
      }
      case 'DATA':
        if (mailFrom === null || rcptTo === null) return reply('503 5.5.1 Need MAIL and RCPT first');
        if (rest) return reply('501 5.5.4 DATA takes no arguments');
        mode = 'data';
        dataChunks = [];
        dataBytes = 0;
        overflow = false;
        discarded = 0;
        return reply('354 End data with <CR><LF>.<CR><LF>');
      case 'RSET':
        resetTransaction();
        return reply('250 2.0.0 Reset');
      case 'NOOP':
        return reply('250 2.0.0 Ok');
      case 'QUIT':
        reply('221 2.0.0 Bye');
        socket.end();
        return;
      case 'AUTH':
        return reply('502 5.5.1 AUTH is not supported');
      case 'STARTTLS':
        return reply('502 5.5.1 TLS is not supported');
      default:
        return reply('502 5.5.1 Command not implemented');
    }
  };

  const processBuffer = () => {
    if (busy || closed || socket.destroyed) return;
    for (;;) {
      if (buffer.length > MAX_MESSAGE_BYTES + MAX_FILE_BYTES) {
        reply('552 5.3.4 Message exceeds fixed maximum size');
        socket.destroy();
        return;
      }
      const found = takeLine(buffer);
      if (found.error) return protocolError(found.error);
      if (found.line === null) return;
      buffer = found.rest;
      if (mode === 'data') handleDataLine(found.line);
      else handleCommandLine(found.line);
      if (busy || socket.destroyed) return;
    }
  };

  socket.on('data', (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    processBuffer();
  });

  socket.write(`220 ${HOST} ESMTP isolated test inbox\r\n`);
}

async function saveMessage(directory, raw) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = randomUUID();
    const finalPath = path.join(directory, `${id}.eml`);
    const tempPath = path.join(directory, `.tmp-${id}`);
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(raw);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(tempPath).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      // link() is atomic and refuses to replace an existing message file.
      await link(tempPath, finalPath);
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    await unlink(tempPath).catch(() => {});
    try {
      const dir = await open(directory, 'r');
      try {
        await dir.sync();
      } catch {
        // Directory fsync is not supported on every platform.
      } finally {
        await dir.close();
      }
    } catch {
      // Best effort durability; the message file itself was fsynced.
    }
    return id;
  }
  throw new Error('could not allocate a message file');
}

async function main(argv) {
  const directory = argv[0];
  const portText = argv[1];
  if (!directory || !path.isAbsolute(directory)) {
    throw new Error('usage: node scripts/test_inbox.mjs /absolute/existing/maildir <port>');
  }
  const port = Number(portText);
  if (portText === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('port must be 0 (ephemeral) or a number from 1 to 65535');
  }
  let info;
  try {
    info = await stat(directory);
  } catch {
    throw new Error('maildir must be an existing directory');
  }
  if (!info.isDirectory()) throw new Error('maildir must be an existing directory');
  await access(directory, constants.W_OK | constants.X_OK);

  const server = createServer();
  const sockets = new Set();
  server.on('connection', (socket) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.end('421 4.2.1 Too many connections\r\n');
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    handleConnection(socket, directory);
  });

  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => rejectListen(error);
    server.once('error', onError);
    server.listen(port, HOST, () => {
      server.off('error', onError);
      resolveListen();
    });
  });
  const address = server.address();

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    for (const socket of sockets) socket.destroy();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  process.stdout.write(`READY ${address.port}\n`);
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`test inbox: ${error.message}\n`);
    process.exit(1);
  });
}
