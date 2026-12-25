import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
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

test('a deleted file stays deleted even though someone had it open', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  tab.type('% unsaved when it was deleted\n', 0);
  await call(alice, 'DELETE', `/api/projects/${project.id}/files/main.tex`);
  await until(() => tab.closed, 'closed');
  assert.equal(tab.closed.code, 4004);
  await sleep(2600);
  assert.equal(await read(path.join(project.dir, 'main.tex')), null, 'the deleted file came back');

  // Opening a name that isn't there no longer creates it.
  const ghost = openEditor(bob, project.id, 'main.tex');
  await until(() => ghost.closed, 'refused');
  ghost.close();
  assert.equal(ghost.closed.code, 4004);
  assert.equal(await read(path.join(project.dir, 'main.tex')), null);
});
