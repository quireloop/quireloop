import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as Y from 'yjs';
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
const times = (text, needle) => text.split(needle).length - 1;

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
