import { buildApp } from './index.js';
import { PORT, HOST, DATA_DIR, COMPILE_SANDBOX_MODE } from './config.js';
import fs from 'node:fs/promises';
import path from 'node:path';

// Found at start rather than at someone's first save: a data folder this
// process cannot write to (the usual cause is a Docker volume owned by
// another uid) otherwise shows up as sign-ups and saves failing one by one.
try {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const probe = path.join(DATA_DIR, `.write-test-${process.pid}`);
  await fs.writeFile(probe, '');
  await fs.rm(probe);
} catch (err) {
  console.error(`Quireloop cannot write to its data folder ${DATA_DIR}: ${err.message}`);
  console.error('Give it to the user this server runs as (in Docker: sudo chown -R 1000:1000 ./data) and start again.');
  process.exit(1);
}
import { sandboxStatus } from './lib/compileSandbox.js';
import { startSyncClient, stopSyncClient } from './lib/syncClient.js';
import { startFolderCopy, stopFolderCopy } from './lib/folderCopy.js';
import { startAutosave, stopAutosave } from './lib/versions.js';

const app = await buildApp();

const sandbox = await sandboxStatus();
if (sandbox === 'on') app.log.info('compile sandbox: on');
else if (COMPILE_SANDBOX_MODE === 'required') {
  app.log.error('compile sandbox: cannot start, and it is required, so every compile will be refused. See "What a compile may touch" in docs/install-server.md');
} else app.log.warn(`compile sandbox: ${sandbox}. LaTeX runs with this server's full access, see docs/install-server.md`);

// A hard kill mid-request could cut off a compile or a collaborative-edit
// flush halfway. LaunchAgent and systemd both send SIGTERM before SIGKILL, so
// draining in-flight requests here is the normal restart path, not an edge
// case. (Torn JSON state files are separately prevented by the atomic writes
// in lib/jsonStore.js.)
await startSyncClient(app.log);
await startFolderCopy(app.log);
startAutosave(app.log);

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`${signal} received, shutting down`);
    // Closing writes every open file to disk first (the preClose hook in
    // index.js). If something hangs, leave before the service manager's
    // SIGKILL does it for us, still with a line in the log saying so.
    setTimeout(() => {
      app.log.error('shutdown did not finish in 20s, exiting anyway');
      process.exit(1);
    }, 20_000).unref();
    try {
      stopSyncClient();
      stopFolderCopy();
      stopAutosave();
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error(err, 'error during shutdown');
      process.exit(1);
    }
  });
}

app.listen({ port: PORT, host: HOST }, (err, address) => {
  if (err) {
    app.log.error(err);
    process.exit(1);
  }
  console.log(`IDE server listening on ${address}`);
});
