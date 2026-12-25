import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveUserPath } from '../lib/storage.js';
import { upsertFileEntry, removeFileEntry, renamePathEntries, syncFilesFromDisk } from '../lib/manifest.js';
import { requireProjectAccess, requireProjectWrite } from '../lib/authMiddleware.js';
import * as collab from '../lib/collab.js';

// What a browser may show in place. Anything else is sent as a download, and
// nothing is ever sent as HTML: a project file is written by whoever can edit
// the project, and would otherwise run as a page of this site.
const INLINE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

async function exists(target) {
  return fs.lstat(target).then(() => true, () => false);
}

export default async function filesRoutes(app) {
  app.get('/api/projects/:id/files/*', { preHandler: requireProjectAccess }, async (req, reply) => {
    try {
      const filePath = await resolveUserPath(req.ownerId, req.params.id, req.params['*']);
      const content = await fs.readFile(filePath, 'utf8');
      return reply.type('text/plain').send(content);
    } catch {
      return reply.code(404).send({ error: 'file not found' });
    }
  });

  // The file as it is, for showing a figure or a PDF in the interface.
  app.get('/api/projects/:id/raw/*', { preHandler: requireProjectAccess }, async (req, reply) => {
    try {
      const relPath = req.params['*'];
      const filePath = await resolveUserPath(req.ownerId, req.params.id, relPath);
      const buffer = await fs.readFile(filePath);
      const type = INLINE_TYPES[path.extname(relPath).toLowerCase()];
      reply.header('x-content-type-options', 'nosniff');
      // No scripts, whatever the file turns out to hold.
      reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (!type) {
        reply.header('content-disposition', `attachment; filename="${path.basename(relPath).replace(/[^\w.-]/g, '_')}"`);
      }
      return reply.type(type ?? 'application/octet-stream').send(buffer);
    } catch {
      return reply.code(404).send({ error: 'file not found' });
    }
  });

  app.put('/api/projects/:id/files/*', { preHandler: requireProjectWrite }, async (req, reply) => {
    const relPath = req.params['*'];
    try {
      const filePath = await resolveUserPath(req.ownerId, req.params.id, relPath);
      // "New file" asks for this, so a name that is already taken is refused
      // instead of emptying the file that has it.
      if (req.query?.create !== undefined && (await exists(filePath))) {
        return reply.code(409).send({ error: `"${relPath}" already exists` });
      }
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const body = typeof req.body === 'string' ? req.body : (req.body?.content ?? '');
      // In turn with the file's own saves: someone may have it open, and their
      // room then merges this in as it would any outside edit.
      await collab.withFile(req.ownerId, req.params.id, relPath, () => fs.writeFile(filePath, body));
      await upsertFileEntry(req.ownerId, req.params.id, relPath);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.delete('/api/projects/:id/files/*', { preHandler: requireProjectWrite }, async (req, reply) => {
    const relPath = req.params['*'];
    try {
      const filePath = await resolveUserPath(req.ownerId, req.params.id, relPath);
      // Before the file goes: an open room would otherwise save it back.
      await collab.closePath(req.ownerId, req.params.id, relPath);
      await fs.rm(filePath, { force: true });
      await removeFileEntry(req.ownerId, req.params.id, relPath);
      return reply.code(204).send();
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // Deletes any mix of files and folders in one request — folders recurse.
  // Reuses syncFilesFromDisk (same function the git-pull route relies on)
  // to rebuild the manifest in one pass instead of hand-tracking prefix
  // matches for folder entries.
  app.post('/api/projects/:id/files/delete-many', { preHandler: requireProjectWrite }, async (req, reply) => {
    const { paths } = req.body ?? {};
    if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== 'string' || !p)) {
      return reply.code(400).send({ error: 'paths required' });
    }
    try {
      for (const relPath of paths) {
        const filePath = await resolveUserPath(req.ownerId, req.params.id, relPath);
        await collab.closePath(req.ownerId, req.params.id, relPath);
        await fs.rm(filePath, { recursive: true, force: true });
      }
      return await syncFilesFromDisk(req.ownerId, req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/rename', { preHandler: requireProjectWrite }, async (req, reply) => {
    const { oldPath, newPath } = req.body ?? {};
    if (!oldPath || !newPath || typeof oldPath !== 'string' || typeof newPath !== 'string') {
      return reply.code(400).send({ error: 'oldPath and newPath are required' });
    }
    try {
      const from = await resolveUserPath(req.ownerId, req.params.id, oldPath);
      const to = await resolveUserPath(req.ownerId, req.params.id, newPath);
      if (!(await exists(from))) return reply.code(404).send({ error: `"${oldPath}" no longer exists` });
      // A rename onto an existing name replaces it without a word, and the
      // file that was there is gone.
      if (from !== to && (await exists(to))) {
        return reply.code(409).send({ error: `"${newPath}" already exists` });
      }
      await fs.mkdir(path.dirname(to), { recursive: true });
      // Open editors are saved and sent off the old name first. Left
      // connected, their next save recreated the old file beside the new one.
      await collab.beforeMove(req.ownerId, req.params.id, oldPath, newPath);
      await fs.rename(from, to);
      await collab.afterMove(req.ownerId, req.params.id, oldPath, newPath);
      await renamePathEntries(req.ownerId, req.params.id, oldPath, newPath);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/folders', { preHandler: requireProjectWrite }, async (req, reply) => {
    const { path: folderPath } = req.body ?? {};
    if (!folderPath || typeof folderPath !== 'string') return reply.code(400).send({ error: 'path is required' });
    try {
      const dirPath = await resolveUserPath(req.ownerId, req.params.id, folderPath);
      await fs.mkdir(dirPath, { recursive: true });
      await upsertFileEntry(req.ownerId, req.params.id, folderPath, { type: 'folder' });
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/projects/:id/upload', { preHandler: requireProjectWrite }, async (req, reply) => {
    let data;
    let buffer;
    try {
      data = await req.file();
      if (!data) return reply.code(400).send({ error: 'no file uploaded' });
      buffer = await data.toBuffer();
    } catch (err) {
      const tooLarge = err.code === 'FST_REQ_FILE_TOO_LARGE';
      return reply.code(tooLarge ? 413 : 400).send({ error: tooLarge ? 'that file is larger than 50 MB' : 'the upload could not be read' });
    }

    // Only the name: a browser may send a whole path, and a folder in it
    // would let an upload land anywhere in the project.
    const name = path.posix.basename(String(data.filename ?? '').replaceAll('\\', '/'));
    if (!name || name === '.' || name === '..') return reply.code(400).send({ error: 'that file has no usable name' });
    // posix: the path is stored and shown with forward slashes on every system.
    // A folder can be named (the file list uploads into the folder selected).
    const folder = typeof req.query?.folder === 'string' ? req.query.folder : 'figures';
    const relPath = path.posix.join(folder, name);
    try {
      const filePath = await resolveUserPath(req.ownerId, req.params.id, relPath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await collab.withFile(req.ownerId, req.params.id, relPath, () => fs.writeFile(filePath, buffer));
      await upsertFileEntry(req.ownerId, req.params.id, relPath, { size: buffer.length, mime: data.mimetype });
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    return { ok: true, path: relPath, size: buffer.length };
  });
}
