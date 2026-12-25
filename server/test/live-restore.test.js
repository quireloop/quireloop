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

test('restoring a version sends open editors away rather than letting them merge the old text back in', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  tab.type('% in version one\n', 0);
  tab.mark(1);
  await until(() => tab.savedSeq === 1, 'saved');
  const version = await call(alice, 'POST', `/api/projects/${project.id}/versions`, { label: 'one' });
  tab.type('% after version one\n', 0);
  tab.mark(2);
  await until(() => tab.savedSeq === 2, 'saved');
  await call(alice, 'POST', `/api/projects/${project.id}/chat`, { text: 'kept through a restore' });

  await call(alice, 'POST', `/api/projects/${project.id}/versions/${version.id}/restore`, {});
  await until(() => tab.closed, 'sent away');
  assert.equal(tab.closed.code, 4000);

  // A browser that missed that and rejoins with its old history is refused
  // too, instead of being merged: merged, the paper would be there twice.
  const stale = openEditor(bob, project.id, 'main.tex');
  Y.applyUpdate(stale.doc, Y.encodeStateAsUpdate(tab.doc));
  await stale.ready;
  await until(() => stale.closed, 'old history refused');
  assert.equal(stale.closed.code, 4000);
  stale.close();
  await sleep(2600);
  const text = await read(path.join(project.dir, 'main.tex'));
  assert.equal(times(text, '\\documentclass'), 1);
  assert.equal(times(text, '% in version one'), 1);
  assert.ok(!text.includes('% after version one'));

  // What isn't the paper's text is not rolled back.
  assert.ok(JSON.stringify(await call(alice, 'GET', `/api/projects/${project.id}/chat`)).includes('kept through a restore'));
  assert.ok((await fs.readdir(path.join(project.dir, '.git'))).length > 0, 'the git repository was removed by a restore');
});
