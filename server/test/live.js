import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync.js';
import * as awarenessProtocol from 'y-protocols/awareness.js';
import * as encoding from 'lib0/encoding.js';
import * as decoding from 'lib0/decoding.js';

// A real server in its own process and data folder, and browsers as a room
// sees them. For tests of what happens to people who are connected, which
// app.inject cannot reach.
const SRC = path.resolve(import.meta.dirname, '../src/start.js');

export async function freePort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

export async function startInstance({ dataDir, port, env = {} } = {}) {
  dataDir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'quireloop-live-'));
  port ??= await freePort();
  const child = spawn(process.execPath, [SRC], {
    env: { ...process.env, QUIRELOOP_DATA_DIR: dataDir, PORT: String(port), QUIRELOOP_OPEN_SIGNUP: 'true', ...env },
    stdio: process.env.DBG ? 'inherit' : 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return { child, dataDir, port, base, cookie: '', exited };
}

// Another person on the same server: same address, their own cookie.
export const asNew = (instance) => ({ ...instance, cookie: '' });

export async function call(instance, method, route, body, raw = false) {
  const res = await fetch(instance.base + route, {
    method,
    headers: {
      cookie: instance.cookie,
      ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
      ...(raw ? { 'content-type': 'text/plain' } : {}),
    },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('session='));
  if (setCookie) instance.cookie = setCookie.split(';')[0];
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error(`${method} ${route}: ${res.status} ${JSON.stringify(data)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function openEditor(instance, projectId, file, { name = 'tab', headers = {} } = {}) {
  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalStateField('user', { name, tag: name });
  const ws = new WebSocket(`ws://127.0.0.1:${instance.port}/ws/${projectId}/${file}`, {
    headers: { cookie: instance.cookie, ...headers },
  });
  const editor = { doc, awareness, ws, savedSeq: 0, saveFailed: null, synced: false, closed: null };
  const send = (build) => {
    const encoder = encoding.createEncoder();
    build(encoder);
    if (ws.readyState === 1) ws.send(encoding.toUint8Array(encoder));
  };
  doc.on('update', (update, origin) => {
    if (origin === ws) return;
    send((e) => {
      encoding.writeVarUint(e, 0);
      syncProtocol.writeUpdate(e, update);
    });
  });
  awareness.on('update', ({ added, updated }, origin) => {
    if (origin === ws) return;
    send((e) => {
      encoding.writeVarUint(e, 1);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(awareness, added.concat(updated)));
    });
  });
  ws.on('message', (data) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(decoder);
    if (type === 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      const kind = syncProtocol.readSyncMessage(decoder, encoder, doc, ws);
      if (kind === syncProtocol.messageYjsSyncStep2) editor.synced = true;
      if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder));
    } else if (type === 1) {
      awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(decoder), ws);
    } else if (type === 4) {
      editor.savedSeq = decoding.readVarUint(decoder);
      editor.saveFailed = null;
    } else if (type === 5) {
      editor.saveFailed = decoding.readVarString(decoder);
    }
  });
  ws.on('error', () => {});
  // The awareness object runs a timer that would keep the test process alive
  // after the server has hung up; the document stays usable.
  ws.on('unexpected-response', (req, res) => {
    editor.closed = { refused: res.statusCode };
    req.destroy();
    awareness.destroy();
  });
  ws.on('close', (code, reason) => {
    editor.closed ??= { code, reason: reason.toString() };
    awareness.destroy();
  });
  editor.ready = new Promise((resolve) => {
    ws.on('open', () => {
      send((e) => {
        encoding.writeVarUint(e, 0);
        syncProtocol.writeSyncStep1(e, doc);
      });
      send((e) => {
        encoding.writeVarUint(e, 1);
        encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
      });
      resolve();
    });
  });
  editor.text = () => doc.getText('content').toString();
  editor.type = (text, at = doc.getText('content').length) => doc.getText('content').insert(at, text);
  // "Tell me when everything up to here is on disk", as the browser asks it.
  editor.mark = (seq) =>
    send((e) => {
      encoding.writeVarUint(e, 4);
      encoding.writeVarUint(e, seq);
    });
  editor.send = send;
  editor.close = () => {
    ws.terminate();
    doc.destroy();
  };
  return editor;
}

export async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) assert.fail(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
