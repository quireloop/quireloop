import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getTestApp, signup, createProject } from './helpers.js';

after(async () => {
  const { cleanup } = await getTestApp();
  await cleanup();
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function multipart(filename, content, type = 'application/octet-stream') {
  const boundary = '----quireloopTest';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('a page on another site cannot act with the visitor\'s session', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'origin@example.com');
  const project = await createProject(app, cookie);
  const put = (headers) =>
    app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/files/notes.tex`,
      headers: { cookie, 'content-type': 'text/plain', host: 'quireloop.lab.example', ...headers },
      payload: 'x',
    });

  // A sibling subdomain is "same-site", so SameSite=Lax lets its cookie through.
  assert.equal((await put({ origin: 'https://wiki.lab.example' })).statusCode, 403);
  assert.equal((await put({ origin: 'https://wiki.lab.example', 'sec-fetch-site': 'same-site' })).statusCode, 403);
  assert.equal((await put({ 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await put({ origin: 'null' })).statusCode, 403);

  assert.equal((await put({ origin: 'https://quireloop.lab.example' })).statusCode, 200);
  assert.equal((await put({ origin: 'https://other.example', 'sec-fetch-site': 'same-origin' })).statusCode, 200);
  // nginx's usual `Host $host` drops a non-standard port.
  assert.equal((await put({ origin: 'https://quireloop.lab.example:8443' })).statusCode, 200);
  assert.equal((await put({ origin: 'https://quireloop.lab.example.evil.test:8443' })).statusCode, 403);
  // Behind a proxy that rewrites Host, the public name arrives here.
  assert.equal((await put({ origin: 'https://public.example', 'x-forwarded-host': 'public.example' })).statusCode, 200);
  // Programs (the sync client, scripts) send neither header.
  assert.equal((await put({})).statusCode, 200);
  // Reading is not affected: links from other sites must still open the app.
  const read = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie, origin: 'https://wiki.lab.example' } });
  assert.equal(read.statusCode, 200);
});

test('"new file" with a name that is taken does not empty the existing file', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'create@example.com');
  const project = await createProject(app, cookie);
  const url = `/api/projects/${project.id}/files/main.tex`;
  const before = (await app.inject({ method: 'GET', url, headers: { cookie } })).body;
  assert.ok(before.includes('\\documentclass'));

  const res = await app.inject({ method: 'PUT', url: `${url}?create=1`, headers: { cookie, 'content-type': 'text/plain' }, payload: '' });
  assert.equal(res.statusCode, 409);
  assert.equal((await app.inject({ method: 'GET', url, headers: { cookie } })).body, before);

  const fresh = await app.inject({
    method: 'PUT',
    url: `/api/projects/${project.id}/files/sections/new.tex?create=1`,
    headers: { cookie, 'content-type': 'text/plain' },
    payload: '',
  });
  assert.equal(fresh.statusCode, 200);
});

test('renaming refuses to replace a file, and keeps the file list and main file right', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'rename@example.com');
  const project = await createProject(app, cookie);
  const rename = (oldPath, newPath) =>
    app.inject({ method: 'POST', url: `/api/projects/${project.id}/rename`, headers: { cookie }, payload: { oldPath, newPath } });
  const put = (file, text) =>
    app.inject({ method: 'PUT', url: `/api/projects/${project.id}/files/${file}`, headers: { cookie, 'content-type': 'text/plain' }, payload: text });
  await put('sections/intro.tex', 'intro\n');
  await put('other.tex', 'other\n');

  assert.equal((await rename('other.tex', 'main.tex')).statusCode, 409);
  assert.equal((await rename('missing.tex', 'x.tex')).statusCode, 404);
  const main = await app.inject({ method: 'GET', url: `/api/projects/${project.id}/files/main.tex`, headers: { cookie } });
  assert.ok(main.body.includes('\\documentclass'), 'the file renamed onto was replaced');

  // The main file follows its new name, so Compile still has something to run.
  assert.equal((await rename('main.tex', 'paper.tex')).statusCode, 200);
  let manifest = (await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: { cookie } })).json();
  assert.equal(manifest.mainFile, 'paper.tex');

  // A folder takes everything in it along.
  assert.equal((await rename('sections', 'parts')).statusCode, 200);
  manifest = (await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: { cookie } })).json();
  const paths = manifest.files.map((f) => f.path);
  assert.ok(paths.includes('parts/intro.tex') && !paths.some((p) => p.startsWith('sections')), paths.join(', '));

  // Deleting the main file picks another instead of leaving a dangling name.
  await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}/files/paper.tex`, headers: { cookie } });
  manifest = (await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: { cookie } })).json();
  assert.ok(manifest.files.some((f) => f.path === manifest.mainFile), `main file "${manifest.mainFile}" does not exist`);
});

test('uploads keep only the file name, and uploaded files cannot run as pages of this site', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'upload@example.com');
  const project = await createProject(app, cookie);
  const upload = (name, content, query = '') => {
    const { payload, headers } = multipart(name, content);
    return app.inject({ method: 'POST', url: `/api/projects/${project.id}/upload${query}`, headers: { cookie, ...headers }, payload });
  };

  const escaped = await upload('../../evil.tex', 'x');
  assert.equal(escaped.statusCode, 200);
  assert.equal(escaped.json().path, 'figures/evil.tex');
  assert.equal((await upload('data.csv', 'a,b\n', '?folder=')).json().path, 'data.csv');
  assert.equal((await upload('plot.png', png, '?folder=results/run1')).json().path, 'results/run1/plot.png');
  assert.equal((await upload('x.png', png, '?folder=../outside')).statusCode, 400);

  await upload('page.html', '<script>alert(document.cookie)</script>', '?folder=');
  await upload('drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', '?folder=');
  const raw = (file) => app.inject({ method: 'GET', url: `/api/projects/${project.id}/raw/${file}`, headers: { cookie } });
  for (const file of ['page.html', 'drawing.svg']) {
    const res = await raw(file);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-disposition'], /^attachment/, `${file} would open as a page`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.doesNotMatch(res.headers['content-type'], /html|svg/);
  }
  const image = await raw('results/run1/plot.png');
  assert.equal(image.headers['content-type'], 'image/png');
  assert.ok(image.rawPayload.equals(png));

  const { cookie: stranger } = await signup(app, 'stranger@example.com');
  const denied = await app.inject({ method: 'GET', url: `/api/projects/${project.id}/raw/results/run1/plot.png`, headers: { cookie: stranger } });
  assert.ok(denied.statusCode === 403 || denied.statusCode === 404);
  assert.equal((await raw('..%2f..%2fusers.json')).statusCode >= 400, true);
});

test('project settings accept only what the server can act on', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'settings@example.com');
  const project = await createProject(app, cookie);
  const patch = (payload) => app.inject({ method: 'PATCH', url: `/api/projects/${project.id}`, headers: { cookie }, payload });
  assert.equal((await patch({ compiler: 'xelatex' })).statusCode, 200);
  // The compiler name ends up on latexmk's command line.
  assert.equal((await patch({ compiler: 'pdflatex -shell-escape' })).statusCode, 400);
  assert.equal((await patch({ compiler: '-e system("id")' })).statusCode, 400);
  assert.equal((await patch({ name: 'x'.repeat(201) })).statusCode, 400);
  const manifest = (await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: { cookie } })).json();
  assert.equal(manifest.compiler, 'xelatex');
});

test('a version holds the paper, not the records kept beside it', async () => {
  const { app, dataDir } = await getTestApp();
  const { cookie, user } = await signup(app, 'versions@example.com');
  const project = await createProject(app, cookie);
  const dir = path.join(dataDir, 'projects', user.id, project.id);
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  await fs.writeFile(path.join(dir, '.git', 'marker'), 'repository');
  await fs.writeFile(path.join(dir, '.quireloop-git-token'), 'secret-token');

  const version = (await app.inject({ method: 'POST', url: `/api/projects/${project.id}/versions`, headers: { cookie }, payload: { label: 'v' } })).json();
  const listed = await app.inject({ method: 'GET', url: `/api/projects/${project.id}/versions/${version.id}/files`, headers: { cookie } });
  assert.doesNotMatch(listed.body, /\.git\/|marker|quireloop-git-token|secret-token/);
  const stored = await fs.readdir(path.join(dir, 'versions', version.id), { recursive: true });
  assert.ok(!stored.some((name) => /^\.git($|[\\/])|\.quireloop/.test(name)), stored.join(', '));

  await fs.writeFile(path.join(dir, '.git', 'marker'), 'repository, later');
  const res = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/versions/${version.id}/restore`, headers: { cookie }, payload: {} });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await fs.readFile(path.join(dir, '.git', 'marker'), 'utf8'), 'repository, later', 'restore rolled the git repository back');
  assert.equal(await fs.readFile(path.join(dir, '.quireloop-git-token'), 'utf8'), 'secret-token');
});

test('deleting a project ends its invite links', async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'links@example.com');
  const { cookie: guest } = await signup(app, 'guest@example.com');
  const project = await createProject(app, cookie);
  const link = (await app.inject({ method: 'POST', url: `/api/projects/${project.id}/share-links`, headers: { cookie }, payload: { role: 'editor' } })).json();
  assert.ok(link.token);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}`, headers: { cookie } })).statusCode < 300, true);
  const join = await app.inject({ method: 'POST', url: `/api/share-links/${link.token}/join`, headers: { cookie: guest } });
  assert.ok(join.statusCode >= 400, `joined a deleted project: ${join.statusCode}`);
});

test('sign-in attempts are counted per visitor behind a local proxy, and the header is ignored from anyone else', async () => {
  const { app } = await getTestApp();
  await signup(app, 'limit@example.com');
  const attempt = (remoteAddress, forwarded, email = 'limit@example.com') =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
      payload: { email, password: 'wrong-password' },
    });

  // Through nginx on the same machine: one noisy visitor must not lock out
  // the rest, which is what happened when every request looked like 127.0.0.1.
  for (let i = 0; i < 12; i += 1) await attempt('127.0.0.1', '198.51.100.7', `nobody${i}@example.com`);
  assert.equal((await attempt('127.0.0.1', '198.51.100.7', 'other@example.com')).statusCode, 429);
  assert.equal((await attempt('127.0.0.1', '198.51.100.8', 'other@example.com')).statusCode, 401);

  // Straight from the network, the header is the visitor's own claim and
  // changing it must not reset their count.
  for (let i = 0; i < 12; i += 1) await attempt('203.0.113.5', `10.0.0.${i}`, `someone${i}@example.com`);
  assert.equal((await attempt('203.0.113.5', '10.9.9.9', 'other2@example.com')).statusCode, 429);
});
