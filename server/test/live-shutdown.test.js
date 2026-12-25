import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as Y from 'yjs';
import { startInstance, call, openEditor, until, sleep } from './live.js';

let server = await startInstance();
after(async () => {
  server.child.kill('SIGKILL');
  await fs.rm(server.dataDir, { recursive: true, force: true });
});

test('a restart writes what was typed in the last moments, and nothing comes back twice', async () => {
  const me = await call(server, 'POST', '/api/auth/signup', { email: 'a@lab.test', password: 'password123' });
  const project = await call(server, 'POST', '/api/projects', { name: 'Paper', templateId: 'article' });
  const file = path.join(server.dataDir, 'projects', me.id, project.id, 'main.tex');
  const tab = openEditor(server, project.id, 'main.tex');
  await tab.ready;
  await until(() => tab.synced, 'first sync');

  tab.type('% typed just before the restart\n', 0);
  // Reaches the server, but its save timer (2s) has not fired yet.
  await sleep(300);
  server.child.kill('SIGTERM');
  await server.exited;
  const onDisk = await fs.readFile(file, 'utf8');
  assert.ok(onDisk.startsWith('% typed just before the restart\n'), 'shutdown must flush open files');
  await until(() => tab.closed, 'tab told the server went away');
  assert.equal(tab.closed.code, 1012);

  // The tab kept typing while the server was down, and rejoins with the
  // history it had: the restarted server must recognise it, not double it.
  tab.type('% typed while it was down\n', 0);
  const { dataDir, port, cookie } = server;
  server = { ...(await startInstance({ dataDir, port })), cookie };
  const again = openEditor(server, project.id, 'main.tex');
  await again.ready;
  await until(() => again.synced, 'sync after restart');
  // What a browser does on reconnect: sends everything it holds.
  Y.applyUpdate(again.doc, Y.encodeStateAsUpdate(tab.doc));
  await until(async () => (await fs.readFile(file, 'utf8')).includes('typed while it was down'), 'offline text saved', 6000);
  const merged = await fs.readFile(file, 'utf8');
  assert.equal(merged.split('\\documentclass').length - 1, 1, 'the document must not be there twice');
  assert.equal(merged.split('typed just before the restart').length - 1, 1);
  again.close();
  tab.close();
});
