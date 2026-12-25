import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as Y from 'yjs';
import { startInstance, asNew, call, openEditor, until, sleep } from './live.js';

// See live-access.test.js. In a file of its own so its waits run beside the
// others instead of after them.
//
// What happens to people who are connected when something changes under
// them. Each of these was a way to lose text, bring a deleted file back, or
// keep writing to a project after being removed from it.
let alice;
let bob;
let aliceId;
let bobId;

before(async () => {
  alice = await startInstance();
  bob = asNew(alice);
  aliceId = (await call(alice, 'POST', '/api/auth/signup', { email: 'a@lab.test', password: 'password123' })).id;
  bobId = (await call(bob, 'POST', '/api/auth/signup', { email: 'b@lab.test', password: 'password123' })).id;
});

after(async () => {
  alice.child.kill('SIGKILL');
  await fs.rm(alice.dataDir, { recursive: true, force: true });
});

async function sharedProject(role = 'editor') {
  const project = await call(alice, 'POST', '/api/projects', { name: 'Paper', templateId: 'article' });
  await call(alice, 'POST', `/api/projects/${project.id}/share`, { email: 'b@lab.test', role });
  return { id: project.id, dir: path.join(alice.dataDir, 'projects', aliceId, project.id) };
}

async function joined(who, projectId, file = 'main.tex', options) {
  const tab = openEditor(who, projectId, file, options);
  await tab.ready;
  await until(() => tab.synced || tab.closed, 'first sync');
  return tab;
}

const read = (file) => fs.readFile(file, 'utf8').catch(() => null);
const times = (text, needle) => text.split(needle).length - 1;

test('a rename takes the history with it: no ghost file, no doubled text for those who had it open', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  tab.type('% before the rename\n', 0);
  await sleep(100);

  await call(alice, 'POST', `/api/projects/${project.id}/rename`, { oldPath: 'main.tex', newPath: 'sections/paper.tex' });
  await until(() => tab.closed, 'old name closed');
  assert.deepEqual(tab.closed, { code: 4004, reason: 'moved sections/paper.tex' });
  // The old room used to live on and write the old file back two seconds later.
  tab.type('% typed into the old name\n', 0);
  await sleep(2600);
  assert.equal(await read(path.join(project.dir, 'main.tex')), null, 'the old file came back');
  const moved = await read(path.join(project.dir, 'sections', 'paper.tex'));
  assert.equal(times(moved, '% before the rename'), 1, 'what was typed before the rename was saved with it');

  const states = await fs.readdir(path.join(project.dir, '.quireloop-ydoc'));
  assert.deepEqual(states, [`${encodeURIComponent('sections/paper.tex')}.bin`]);

  // The same browser, following the file to its new name with everything it
  // holds, including what it typed after the server stopped listening.
  const followed = await joined(bob, project.id, 'sections/paper.tex');
  Y.applyUpdate(followed.doc, Y.encodeStateAsUpdate(tab.doc));
  followed.mark(1);
  await until(() => followed.savedSeq === 1, 'merged and saved');
  const merged = await read(path.join(project.dir, 'sections', 'paper.tex'));
  assert.equal(times(merged, '\\documentclass'), 1, 'the document is there twice');
  assert.equal(times(merged, '% before the rename'), 1);
  assert.equal(times(merged, '% typed into the old name'), 1, 'typing during the rename was lost');
  followed.close();

  // Renaming never replaces another file.
  await call(alice, 'PUT', `/api/projects/${project.id}/files/other.tex`, 'other\n', true);
  await assert.rejects(
    call(alice, 'POST', `/api/projects/${project.id}/rename`, { oldPath: 'other.tex', newPath: 'sections/paper.tex' }),
    (err) => err.status === 409
  );
  assert.equal(await read(path.join(project.dir, 'sections', 'paper.tex')), merged);
});

test('a figure cannot be opened as text and saved back as garbage', async () => {
  const project = await sharedProject();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await fs.mkdir(path.join(project.dir, 'figures'), { recursive: true });
  await fs.writeFile(path.join(project.dir, 'figures', 'dot.png'), png);
  const tab = openEditor(bob, project.id, 'figures/dot.png');
  await until(() => tab.closed, 'refused');
  assert.equal(tab.closed.code, 4005);
  await sleep(300);
  assert.ok((await fs.readFile(path.join(project.dir, 'figures', 'dot.png'))).equals(png));
});
