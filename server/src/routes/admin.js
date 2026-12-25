import fs from 'node:fs/promises';
import path from 'node:path';
import { listUsers, findUserById, updateUser, publicUser } from '../lib/auth.js';
import { homeForUser, conventionalHome } from '../lib/library.js';
import * as collab from '../lib/collab.js';
import { createInvite, listInvites, revokeInvite } from '../lib/invites.js';
import { requireAdmin } from '../lib/authMiddleware.js';
import { getSettings, updateSettings } from '../lib/settings.js';
import { readJson } from '../lib/jsonStore.js';
import { DATA_DIR } from '../config.js';
import { DEFAULT_ASSISTANT_MODEL } from './assistant.js';

// The API key is a secret — never echo it back in full. The masked form is
// enough for the admin to recognize which key is configured.
function maskKey(key) {
  if (!key) return null;
  return key.length > 8 ? `${key.slice(0, 7)}…${key.slice(-4)}` : '••••';
}

// The timer runs every 10 minutes, so an hour is six missed runs.
const BACKUP_STALE_MS = 60 * 60 * 1000;

export default async function adminRoutes(app) {
  app.get('/api/admin/settings', { preHandler: requireAdmin }, async () => {
    const s = await getSettings();
    const envKey = process.env.QUIRELOOP_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '';
    return {
      anthropicApiKey: maskKey(s.anthropicApiKey),
      assistantModel: s.assistantModel || DEFAULT_ASSISTANT_MODEL,
      // When the key comes from the environment, the UI field is informational
      // only — env always wins so ops-managed deployments stay deterministic.
      keyFromEnv: Boolean(envKey),
      // Server-wide fallback only — each member's own key/Ollama pointer in
      // their Account settings takes precedence over everything here.
      ollamaBaseUrl: s.ollamaBaseUrl || '',
      ollamaModel: s.ollamaModel || '',
    };
  });

  app.post('/api/admin/settings', { preHandler: requireAdmin }, async (req, reply) => {
    const { anthropicApiKey, assistantModel, ollamaBaseUrl, ollamaModel } = req.body ?? {};
    const patch = {};
    if (anthropicApiKey !== undefined) {
      if (anthropicApiKey !== '' && anthropicApiKey !== null && !/^sk-ant-/.test(anthropicApiKey)) {
        return reply.code(400).send({ error: 'that does not look like an Anthropic API key (they start with sk-ant-)' });
      }
      patch.anthropicApiKey = anthropicApiKey;
    }
    if (assistantModel !== undefined) {
      if (assistantModel !== '' && assistantModel !== null && !/^[a-z0-9.-]+$/.test(assistantModel)) {
        return reply.code(400).send({ error: 'invalid model id' });
      }
      patch.assistantModel = assistantModel;
    }
    if (ollamaBaseUrl !== undefined) {
      if (ollamaBaseUrl !== '' && ollamaBaseUrl !== null) {
        try {
          new URL(ollamaBaseUrl);
        } catch {
          return reply.code(400).send({ error: 'that does not look like a valid URL' });
        }
      }
      patch.ollamaBaseUrl = ollamaBaseUrl;
    }
    if (ollamaModel !== undefined) {
      patch.ollamaModel = ollamaModel;
    }
    await updateSettings(patch);
    return { ok: true };
  });

  // Written by scripts/quireloop-backup.sh after each finished run. The age is
  // judged here, so a job that silently stopped still shows up as a warning.
  app.get('/api/admin/backup-status', { preHandler: requireAdmin }, async () => {
    const status = await readJson(path.join(DATA_DIR, 'backup-status.json'), {});
    const age = status.lastRun ? Date.now() - new Date(status.lastRun).getTime() : Infinity;
    return { ...status, stale: age > BACKUP_STALE_MS };
  });

  app.get('/api/admin/users', { preHandler: requireAdmin }, async () => {
    const users = await listUsers();
    return Promise.all(
      users.map(async (u) => ({
        ...publicUser(u),
        disabled: Boolean(u.disabled),
        createdAt: u.createdAt,
        homeDir: u.homeDir ?? '',
        unixUser: u.unixUser ?? '',
        // What they'd actually get if homeDir is left blank — shown in the
        // panel so an admin can see the convention already works before
        // deciding whether to override it.
        resolvedHomeDir: (await homeForUser(u)) ?? '',
        // A folder named after their email exists but isn't theirs until an
        // admin says so: an email proves nothing about who signed up.
        suggestedHomeDir: (await conventionalHome(u)) ?? '',
      }))
    );
  });

  // The directory on this host that a member may browse and open projects
  // from. Admin-only on purpose: letting members name their own would make
  // the whole containment check in lib/library.js decorative.
  app.post('/api/admin/users/:id/home-dir', { preHandler: requireAdmin }, async (req, reply) => {
    const { homeDir } = req.body ?? {};
    const user = await findUserById(req.params.id);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    if (user.authProvider === 'pam') {
      // Their home directory comes from the host on every login and is
      // overwritten each time, so anything set here would silently stop
      // applying. Change it in /etc/passwd instead.
      return reply.code(400).send({
        error: "this account's folder is its UNIX home directory — change it on the server, not here",
      });
    }

    const trimmed = typeof homeDir === 'string' ? homeDir.trim() : '';
    // Empty clears the override and falls back to the convention.
    if (trimmed) {
      if (!path.isAbsolute(trimmed)) {
        return reply.code(400).send({ error: 'the folder must be an absolute path, e.g. /home/arjun' });
      }
      let real;
      try {
        real = await fs.realpath(trimmed);
        if (!(await fs.stat(real)).isDirectory()) throw new Error('not a directory');
      } catch {
        return reply.code(400).send({ error: `no such folder on this server: ${trimmed}` });
      }
      // Storing the realpath keeps the containment check comparing like with
      // like, and surfaces the true location if the admin typed a symlink.
      await updateUser(req.params.id, { homeDir: real });
      return { homeDir: real };
    }

    await updateUser(req.params.id, { homeDir: '' });
    return { homeDir: '', resolvedHomeDir: (await homeForUser({ ...user, homeDir: '' })) ?? '' };
  });

  app.post('/api/admin/users/:id/disable', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params;
    if (id === req.userId) {
      return reply.code(400).send({ error: 'you cannot disable your own account' });
    }
    const user = await findUserById(id);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    await updateUser(id, { disabled: true });
    // Their open editing connections end now, not when they next reload.
    await collab.revalidateConnections({ userId: id });
    return { ok: true };
  });

  app.post('/api/admin/users/:id/enable', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params;
    const user = await findUserById(id);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    await updateUser(id, { disabled: false });
    return { ok: true };
  });

  app.post('/api/admin/invites', { preHandler: requireAdmin }, async (req) => {
    const invite = await createInvite(req.userId);
    return { code: invite.code };
  });

  app.get('/api/admin/invites', { preHandler: requireAdmin }, async () => {
    return listInvites();
  });

  app.delete('/api/admin/invites/:code', { preHandler: requireAdmin }, async (req, reply) => {
    const ok = await revokeInvite(req.params.code);
    if (!ok) return reply.code(400).send({ error: 'invite not found or already used' });
    return reply.code(204).send();
  });
}
