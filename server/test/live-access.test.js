import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startInstance, asNew, call, openEditor, until, sleep } from './live.js';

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

test('someone removed from a project is disconnected at once and can write nothing more', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  tab.type('% while allowed\n', 0);
  tab.mark(1);
  await until(() => tab.savedSeq === 1, 'first edit saved');

  await call(alice, 'POST', `/api/projects/${project.id}/unshare`, { userId: bobId });
  await until(() => tab.closed, 'connection closed');
  assert.equal(tab.closed.code, 4003);

  // And cannot come back in.
  const again = openEditor(bob, project.id, 'main.tex');
  await until(() => again.closed, 'refused');
  assert.ok(again.closed.refused === 403 || again.closed.refused === 404, JSON.stringify(again.closed));
  assert.ok((await read(path.join(project.dir, 'main.tex'))).startsWith('% while allowed\n'));
});

test('someone made a viewer stops being able to write without having to reconnect first', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  await call(alice, 'POST', `/api/projects/${project.id}/collaborators/${bobId}/role`, { role: 'viewer' });
  await until(() => tab.closed, 'asked to reconnect');
  assert.equal(tab.closed.code, 4001);

  const viewer = await joined(bob, project.id);
  const owner = await joined(alice, project.id);
  viewer.type('% written by a viewer\n', 0);
  viewer.mark(1);
  await sleep(2600);
  assert.ok(!owner.text().includes('written by a viewer'), 'a viewer edit reached another editor');
  assert.ok(!(await read(path.join(project.dir, 'main.tex'))).includes('written by a viewer'));
  viewer.close();
  owner.close();
});

test('the name beside a cursor is the signed-in account, whatever the tab claims', async () => {
  const project = await sharedProject();
  const owner = await joined(alice, project.id);
  const tab = await joined(bob, project.id, 'main.tex', { name: 'a@lab.test (owner)' });
  await until(() => [...owner.awareness.getStates().values()].some((s) => s.user?.tag === 'a@lab.test (owner)'), 'cursor seen');
  const seen = [...owner.awareness.getStates().values()].find((s) => s.user?.tag === 'a@lab.test (owner)');
  assert.equal(seen.user.name, 'b@lab.test');
  owner.close();
  tab.close();
});

test('another website cannot open an editing connection with the visitor\'s cookie', async () => {
  const project = await sharedProject();
  const foreign = openEditor(alice, project.id, 'main.tex', { headers: { origin: 'https://evil.example' } });
  await until(() => foreign.closed, 'refused');
  assert.equal(foreign.closed.refused, 403);
  const own = await joined(alice, project.id, 'main.tex', { headers: { origin: alice.base } });
  assert.equal(own.closed, null);
  own.close();
});

test('changing the password, or signing out everywhere, ends the other sessions and their open editors', async () => {
  const project = await sharedProject();
  const elsewhere = asNew(alice);
  await call(elsewhere, 'POST', '/api/auth/login', { email: 'b@lab.test', password: 'password123' });
  const stolen = await joined(elsewhere, project.id);

  await call(bob, 'POST', '/api/auth/change-password', { currentPassword: 'password123', newPassword: 'password456' });
  await until(() => stolen.closed, 'other session editor closed');
  assert.equal(stolen.closed.code, 4003);
  await assert.rejects(call(elsewhere, 'GET', '/api/projects'), (err) => err.status === 401);
  // The browser that changed it carries on.
  assert.ok(Array.isArray(await call(bob, 'GET', '/api/projects')));

  const second = asNew(alice);
  await call(second, 'POST', '/api/auth/login', { email: 'b@lab.test', password: 'password456' });
  const tab = await joined(second, project.id);
  await call(bob, 'POST', '/api/auth/logout-all');
  await until(() => tab.closed, 'closed by sign-out everywhere');
  await assert.rejects(call(second, 'GET', '/api/projects'), (err) => err.status === 401);
  await assert.rejects(call(bob, 'GET', '/api/projects'), (err) => err.status === 401);
  await call(bob, 'POST', '/api/auth/login', { email: 'b@lab.test', password: 'password456' });
});

test('a disabled account loses its open editors', async () => {
  const project = await sharedProject();
  const tab = await joined(bob, project.id);
  await call(alice, 'POST', `/api/admin/users/${bobId}/disable`, {});
  await until(() => tab.closed, 'closed');
  assert.equal(tab.closed.code, 4003);
  await call(alice, 'POST', `/api/admin/users/${bobId}/enable`, {});
});
