import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getTestApp, signup } from './helpers.js';

after(async () => {
  const { cleanup } = await getTestApp();
  await cleanup();
});

// Text typed at the worst moment: while a save is being written, or while
// another request is replacing the project's files.
async function openProject(email) {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, email);
  const res = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { name: 'Merge', templateId: 'article' } });
  const project = res.json();
  const collab = await import('../src/lib/collab.js');
  const { projectDir } = await import('../src/lib/storage.js');
  const file = path.join(projectDir(project.ownerId, project.id), 'main.tex');
  return { collab, project, file };
}

test('typing while a save is being written survives an outside edit that follows', async () => {
  const { collab, project, file } = await openProject('merge@example.com');
  const room = await collab.getRoom(project.ownerId, project.id, 'main.tex');
  const text = room.doc.getText('content');

  text.insert(0, '% typed before the save\n');
  const saving = collab.flushProject(project.ownerId, project.id);
  // The save has read the text once `dirty` drops; it is now writing the file.
  while (room.dirty) await new Promise((resolve) => setImmediate(resolve));
  text.insert(0, '% typed during the save\n');
  await saving;

  const onDisk = await fs.readFile(file, 'utf8');
  assert.ok(!onDisk.includes('typed during'), 'the edit was meant to miss this save');
  await fs.writeFile(file, `${onDisk}% pulled from git\n`);
  await collab.rereadProject(project.ownerId, project.id);

  const merged = text.toString();
  assert.ok(merged.includes('% pulled from git'));
  assert.ok(merged.includes('% typed before the save'));
  assert.ok(merged.includes('% typed during the save'), 'text typed during the save was deleted by the merge');
  await collab.releaseRoom(room);
});

test('operations that replace a project\'s files never overlap', async () => {
  const { collab, project } = await openProject('lock@example.com');
  let running = 0;
  let most = 0;
  const replace = () => collab.withProjectLock(project.ownerId, project.id, async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
  });
  await Promise.all([replace(), replace(), replace(), replace()]);
  assert.equal(most, 1, 'two of them ran at once');
});

test('a file nobody has open is saved, freed, and opens again as the same document', async () => {
  const { collab, project, file } = await openProject('idle@example.com');
  const Y = await import('yjs');
  const room = await collab.getRoom(project.ownerId, project.id, 'main.tex');
  room.doc.getText('content').insert(0, '% before it was freed\n');
  const browser = Y.encodeStateAsUpdate(room.doc);
  await collab.releaseRoom(room);
  assert.equal(room.closed, true);
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('% before it was freed\n'));

  const again = await collab.getRoom(project.ownerId, project.id, 'main.tex');
  assert.notEqual(again, room);
  Y.applyUpdate(again.doc, browser);
  const text = again.doc.getText('content').toString();
  assert.equal(text.split('\\documentclass').length, 2, 'the document is there twice');
  await collab.releaseRoom(again);
});
