import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

// A real git server (git's own http-backend behind a password) and a `git`
// on the PATH that writes down every command line it is given. Together they
// show the token still works for clone, push and pull, and that it is never
// put where `ps` shows it to every account on the server.
const TOKEN = 'glpat-SECRET-token-1234567890';
const BASIC = `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}`;
const BACKEND = '/usr/lib/git-core/git-http-backend';

function available() {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('openssl', ['version']);
    execFileSync('test', ['-x', BACKEND]);
    return true;
  } catch {
    return false;
  }
}
const skip = !available() && 'needs openssl and git-http-backend';

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'quireloop-git-'));
const argvLog = path.join(work, 'argv.log');
let server;
let remoteUrl;
let app;
let cookie;
const seenAuth = new Set();

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'pipe' }).toString();

before(async () => {
  if (skip) return;
  const realGit = sh('which', ['git']).trim();
  await fs.mkdir(path.join(work, 'bin'));
  await fs.writeFile(path.join(work, 'bin', 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argvLog}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });

  // The remote: a bare repository with one commit.
  const bare = path.join(work, 'repos', 'paper.git');
  await fs.mkdir(bare, { recursive: true });
  sh(realGit, ['init', '--bare', '-b', 'main', bare]);
  sh(realGit, ['-C', bare, 'config', 'http.receivepack', 'true']);
  const seed = path.join(work, 'seed');
  await fs.mkdir(seed);
  sh(realGit, ['init', '-b', 'main', seed]);
  await fs.writeFile(path.join(seed, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFrom the remote.\n\\end{document}\n');
  sh(realGit, ['-C', seed, 'add', '.']);
  sh(realGit, ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'first']);
  sh(realGit, ['-C', seed, 'push', bare, 'main']);

  sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(work, 'key.pem'), '-out', path.join(work, 'cert.pem')]);
  server = https.createServer(
    { key: await fs.readFile(path.join(work, 'key.pem')), cert: await fs.readFile(path.join(work, 'cert.pem')) },
    (req, res) => {
      if (req.headers.authorization !== BASIC) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' });
        return res.end();
      }
      seenAuth.add(req.url.split('?')[0]);
      const url = new URL(req.url, 'https://localhost');
      const cgi = spawn(BACKEND, [], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: path.join(work, 'repos'),
          GIT_HTTP_EXPORT_ALL: '1',
          REQUEST_METHOD: req.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
          REMOTE_USER: 'git',
        },
      });
      req.pipe(cgi.stdin);
      let head = Buffer.alloc(0);
      let sent = false;
      cgi.stdout.on('data', (chunk) => {
        if (sent) return res.write(chunk);
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return undefined;
        const headers = {};
        let status = 200;
        for (const line of head.subarray(0, end).toString().split('\r\n')) {
          const [name, ...rest] = line.split(': ');
          if (name.toLowerCase() === 'status') status = Number(rest.join(': ').slice(0, 3));
          else headers[name] = rest.join(': ');
        }
        res.writeHead(status, headers);
        res.write(head.subarray(end + 4));
        sent = true;
        return undefined;
      });
      cgi.stdout.on('end', () => res.end());
    }
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  remoteUrl = `https://localhost:${server.address().port}/paper.git`;

  process.env.PATH = `${path.join(work, 'bin')}:${process.env.PATH}`;
  process.env.GIT_SSL_NO_VERIFY = '1'; // the test server's certificate is self-signed
  const helpers = await import('./helpers.js');
  ({ app } = await helpers.getTestApp());
  ({ cookie } = await helpers.signup(app, 'git@example.com'));
});

after(async () => {
  if (!skip) {
    const { cleanup } = await (await import('./helpers.js')).getTestApp();
    await cleanup();
    server.close();
    server.closeAllConnections();
  }
  await fs.rm(work, { recursive: true, force: true });
});

const post = (url, payload) => app.inject({ method: 'POST', url, headers: { cookie }, payload });

test('a private repository is cloned, pushed to and pulled from, and the token never reaches a command line', { skip }, async () => {
  const wrong = await post('/api/projects/import-git', { name: 'Paper', gitUrl: remoteUrl, token: 'wrong' });
  assert.equal(wrong.statusCode, 400);

  const imported = await post('/api/projects/import-git', { name: 'Paper', gitUrl: remoteUrl, token: TOKEN });
  assert.equal(imported.statusCode, 201, imported.body);
  const id = imported.json().id;
  const file = (await app.inject({ method: 'GET', url: `/api/projects/${id}/files/main.tex`, headers: { cookie } })).body;
  assert.ok(file.includes('From the remote.'));

  // Push an edit.
  await app.inject({
    method: 'PUT',
    url: `/api/projects/${id}/files/main.tex`,
    headers: { cookie, 'content-type': 'text/plain' },
    payload: file.replace('From the remote.', 'From the remote.\nEdited in Quireloop.'),
  });
  const committed = await post(`/api/projects/${id}/git/commit`, { message: 'edit' });
  assert.equal(committed.statusCode, 200, committed.body);
  const pushed = await post(`/api/projects/${id}/git/push`, {});
  assert.equal(pushed.statusCode, 200, pushed.body);
  const bare = path.join(work, 'repos', 'paper.git');
  assert.ok(sh('git', ['-C', bare, 'show', 'main:main.tex']).includes('Edited in Quireloop.'));

  // Someone else pushes; pull it in.
  const other = path.join(work, 'other');
  sh('git', ['clone', bare, other]);
  await fs.appendFile(path.join(other, 'notes.tex'), 'A co-author on another machine.\n');
  sh('git', ['-C', other, 'add', '.']);
  sh('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'notes']);
  sh('git', ['-C', other, 'push', 'origin', 'main']);
  const pulled = await post(`/api/projects/${id}/git/pull`, {});
  assert.equal(pulled.statusCode, 200, pulled.body);
  const notes = await app.inject({ method: 'GET', url: `/api/projects/${id}/files/notes.tex`, headers: { cookie } });
  assert.equal(notes.body, 'A co-author on another machine.\n');

  assert.ok(seenAuth.has('/paper.git/git-upload-pack') && seenAuth.has('/paper.git/git-receive-pack'), [...seenAuth].join(', '));
  const commands = await fs.readFile(argvLog, 'utf8');
  assert.ok(commands.includes('clone') && commands.includes('push') && commands.includes('pull'));
  assert.ok(!commands.includes(TOKEN), 'the token was passed on a git command line');
  assert.ok(!commands.includes(BASIC.slice(6)), 'the encoded token was passed on a git command line');
  // And not left in the repository's settings either.
  const { dataDir } = await (await import('./helpers.js')).getTestApp();
  const config = sh('sh', ['-c', `cat "${dataDir}"/projects/*/${id}/.git/config`]);
  assert.ok(!config.includes(TOKEN));
});
