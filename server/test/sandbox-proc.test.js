import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { getTestApp, signup, createProject } from './helpers.js';

// Docker on a Linux server hides parts of /proc, and the kernel then refuses a
// new one inside the container: `bwrap --proc` fails while everything else
// works. This stands in for such a server with a bwrap that refuses --proc.
const quick = { reject: false };
const real = (await execa('sh', ['-c', 'command -v bwrap'], quick).catch(() => ({}))).stdout;
const canRun = real && (await execa(real, ['--ro-bind', '/', '/', '--unshare-all', 'true'], quick)).exitCode === 0;
const hasTex = (await execa('lualatex', ['--version'], quick).catch(() => ({}))).exitCode === 0;
const skip = !(canRun && hasTex) && 'needs bubblewrap and lualatex';

const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'quireloop-bwrap-'));
if (!skip) {
  await fs.writeFile(
    path.join(bin, 'bwrap'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = --proc ] && { echo "bwrap: Can't mount proc on /proc: Operation not permitted" >&2; exit 1; }; done\nexec ${real} "$@"\n`,
    { mode: 0o755 }
  );
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.QUIRELOOP_COMPILE_SANDBOX = 'required';
}

after(async () => {
  const { cleanup } = await getTestApp();
  await cleanup();
  await fs.rm(bin, { recursive: true, force: true });
});

test('compiles stay sandboxed where the sandbox cannot have its own /proc', { skip }, async () => {
  const { app } = await getTestApp();
  const { cookie } = await signup(app, 'proc@example.com');
  const project = await createProject(app, cookie, 'No proc');
  const url = `/api/projects/${project.id}`;
  const compile = async () => (await app.inject({ method: 'POST', url: `${url}/compile`, headers: { cookie } })).json();

  const plain = await compile();
  assert.equal(plain.success, true, plain.log.slice(-600));

  await app.inject({ method: 'PATCH', url, headers: { cookie }, payload: { compiler: 'lualatex' } });
  await app.inject({
    method: 'PUT',
    url: `${url}/files/main.tex`,
    headers: { cookie, 'content-type': 'text/plain' },
    payload: String.raw`\documentclass{article}\begin{document}\directlua{
      for _, pid in ipairs({"self", "1", "${process.pid}"}) do
        local f = io.open("/proc/" .. pid .. "/environ", "r")
        texio.write_nl("PROC" .. pid .. ":" .. tostring(f and f:read("*a")))
      end}x\end{document}`,
  });
  const lua = await compile();
  assert.equal(lua.success, true, lua.log.slice(-600));
  for (const pid of ['self', '1', process.pid]) assert.match(lua.log, new RegExp(`PROC${pid}:nil`));
});

test('a sandbox that cannot do what a compile needs is not reported as on', { skip }, async () => {
  // In a process of its own, because the answer is remembered.
  const strict = path.join(bin, 'strict');
  await fs.mkdir(strict);
  await fs.writeFile(
    path.join(strict, 'bwrap'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = --tmpfs ] && exit 1; done\nexec ${real} "$@"\n`,
    { mode: 0o755 }
  );
  const lib = path.resolve(import.meta.dirname, '../src/lib/compileSandbox.js');
  const { stdout } = await execa(
    process.execPath,
    ['--input-type=module', '-e', `console.log(await (await import(${JSON.stringify(lib)})).sandboxStatus())`],
    { env: { PATH: `${strict}:${process.env.PATH}` } }
  );
  assert.equal(stdout, 'unavailable');
});
