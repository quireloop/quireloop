import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startInstance, asNew, call, openEditor, until } from './live.js';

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

test('"saved" is only said once the text is on disk, and a failed save is said out loud', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const project = await sharedProject();
  const file = path.join(project.dir, 'main.tex');
  const tab = await joined(bob, project.id);
  tab.type('% first\n', 0);
  tab.mark(1);
  await until(() => tab.savedSeq === 1, 'acknowledged');
  assert.ok((await read(file)).startsWith('% first\n'), 'acknowledged before it was on disk');

  // The disk stops taking writes (full, read-only, permissions).
  const before = await read(file);
  await fs.chmod(path.join(project.dir, '.quireloop-ydoc'), 0o555);
  await fs.chmod(project.dir, 0o555);
  try {
    tab.type('% second\n', 0);
    tab.mark(2);
    await until(() => tab.saveFailed, 'told the save failed', 6000);
    assert.equal(tab.savedSeq, 1, 'a save that failed was acknowledged');
    assert.equal(await read(file), before);
  } finally {
    await fs.chmod(project.dir, 0o755);
    await fs.chmod(path.join(project.dir, '.quireloop-ydoc'), 0o755);
  }
  // It keeps trying, and says so when it works.
  await until(() => tab.savedSeq === 2, 'saved after the disk came back', 9000);
  assert.equal(tab.saveFailed, null);
  assert.ok((await read(file)).startsWith('% second\n% first\n'));
  tab.close();
});
