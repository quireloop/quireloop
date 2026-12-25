import { gitStatus, gitCommit, setRemote, pushProject, pullProject } from '../lib/projectGit.js';
import { syncFilesFromDisk } from '../lib/manifest.js';
import { requireProjectAccess, requireProjectWrite } from '../lib/authMiddleware.js';
import * as collab from '../lib/collab.js';

export default async function gitRoutes(app) {
  app.get('/api/projects/:id/git/status', { preHandler: requireProjectAccess }, async (req, reply) => {
    try {
      await collab.flushProject(req.ownerId, req.params.id);
      return await gitStatus(req.ownerId, req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/commit', { preHandler: requireProjectWrite }, async (req, reply) => {
    const { message } = req.body ?? {};
    try {
      await collab.flushProject(req.ownerId, req.params.id);
      return await gitCommit(req.ownerId, req.params.id, message);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/remote', { preHandler: requireProjectWrite }, async (req, reply) => {
    const { url, token } = req.body ?? {};
    if (!url) return reply.code(400).send({ error: 'a git URL is required' });
    try {
      return await setRemote(req.ownerId, req.params.id, url, token);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/push', { preHandler: requireProjectWrite }, async (req, reply) => {
    try {
      await collab.flushProject(req.ownerId, req.params.id);
      return await pushProject(req.ownerId, req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/pull', { preHandler: requireProjectWrite }, async (req, reply) => {
    try {
      // What is still only in memory goes to disk first, or the pull would
      // merge with text that is two seconds old and the rest would be lost.
      await collab.flushProject(req.ownerId, req.params.id);
      // Nothing is saved while git rewrites the files. Afterwards every open
      // file takes the pulled text in as it would any outside edit, keeping
      // its history. Throwing the rooms away here, as a restore does, left
      // editors disconnected for good, and a tab that came back still holding
      // the old history ended up with the whole file twice.
      const result = await collab.withProjectLock(req.ownerId, req.params.id, () =>
        pullProject(req.ownerId, req.params.id)
      );
      await syncFilesFromDisk(req.ownerId, req.params.id);
      await collab.rereadProject(req.ownerId, req.params.id);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });
}
