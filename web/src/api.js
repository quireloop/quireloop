import { BASE_PATH } from './basePath.js';

const BASE = `${BASE_PATH}/api`;

// File names can hold '#', '?' or '%', which would otherwise cut the address
// short or change its meaning. The slashes between folders stay.
export const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(BASE + path, options);
  } catch {
    throw Object.assign(new Error('The server cannot be reached right now.'), { offline: true });
  }
  if (!res.ok && res.status !== 204) {
    const body = await res.json().catch(() => ({}));
    // The session ended (signed out elsewhere, or it ran out). The app shows
    // the sign-in page instead of a workspace where every action fails.
    if (res.status === 401) window.dispatchEvent(new Event('quireloop:signed-out'));
    throw Object.assign(new Error(body.error || `request failed: ${res.status}`), { status: res.status });
  }
  if (res.status === 204) return null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) return res.json();
  return res.text();
}

const postJson = (path, body) =>
  request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });

export const linkApi = {
  status: () => request('/link/status'),
  probe: (url) => postJson('/link/probe', { url }),
  start: (url, deviceName, fingerprint) => postJson('/link/start', { url, deviceName, fingerprint }),
  cancel: () => postJson('/link/cancel'),
  disconnect: () => postJson('/link/disconnect'),
  syncNow: () => postJson('/link/sync-now'),
  publish: (id) => postJson(`/link/publish/${id}`),
  // Asked of the server, in the browser that is signed in there.
  describe: (code) => request(`/sync/pair/${encodeURIComponent(code)}`),
  approve: (code) => postJson(`/sync/pair/${encodeURIComponent(code)}/approve`),
  listDevices: () => request('/sync/devices'),
  revokeDevice: (id) => request(`/sync/devices/${id}`, { method: 'DELETE' }),
};

export const backupApi = {
  status: () => request('/admin/backup-status'),
  folder: () => request('/link/backup-folder'),
  setFolder: (path) => postJson('/link/backup-folder', { path }),
  copyNow: () => postJson('/link/backup-folder/run'),
};

export const assistantApi = {
  models: () => request('/assistant/models'),
  findOllamaModels: (baseUrl) => postJson('/assistant/ollama-models', { baseUrl }),
};

export const api = {
  checkGrammar: (id, text) => postJson(`/projects/${id}/grammar`, { text }),
  plainText: (id, text) => postJson(`/projects/${id}/plain-text`, { text }),
  grammarConfig: () => request('/grammar/config'),
  listTemplates: () => request('/templates'),
  listProjects: () => request('/projects'),
  createProject: (name, templateId) =>
    request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, templateId }),
    }),
  importFromGit: (name, gitUrl, token) =>
    request('/projects/import-git', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, gitUrl, token }),
    }),
  uploadProjectZip: (name, file) => {
    const form = new FormData();
    form.append('file', file);
    const qs = name ? `?name=${encodeURIComponent(name)}` : '';
    return request(`/projects/upload-zip${qs}`, { method: 'POST', body: form });
  },
  libraryRoots: () => request('/library/roots'),
  browseLibrary: (path) => request(`/library/browse?path=${encodeURIComponent(path)}`),
  openFolder: (path, name) =>
    request('/projects/open-folder', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, name }),
    }),
  getProject: (id) => request(`/projects/${id}`),
  renameProject: (id, name) =>
    request(`/projects/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  setCompiler: (id, compiler) =>
    request(`/projects/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ compiler }),
    }),
  setMainFile: (id, mainFile) =>
    request(`/projects/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mainFile }),
    }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),
  downloadUrl: (id) => `${BASE}/projects/${id}/download`,
  clean: (id) => request(`/projects/${id}/clean`, { method: 'POST' }),

  shareProject: (id, email, role) =>
    request(`/projects/${id}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, role }),
    }),
  shareWithMembers: (id, members) =>
    request(`/projects/${id}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ members }),
    }),
  shareableUsers: (id) => request(`/projects/${id}/shareable-users`),
  unshareProject: (id, userId) =>
    request(`/projects/${id}/unshare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId }),
    }),
  setCollaboratorRole: (id, userId, role) =>
    request(`/projects/${id}/collaborators/${userId}/role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    }),

  createShareLink: (id, role) =>
    request(`/projects/${id}/share-links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    }),
  listShareLinks: (id) => request(`/projects/${id}/share-links`),
  revokeShareLink: (id, token) => request(`/projects/${id}/share-links/${token}`, { method: 'DELETE' }),
  joinShareLink: (token) => request(`/share-links/${token}/join`, { method: 'POST' }),

  readFile: (id, path) => request(`/projects/${id}/files/${encodePath(path)}`),
  writeFile: (id, path, content) =>
    request(`/projects/${id}/files/${encodePath(path)}`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: content,
    }),
  // Refused if the name is taken, so "New file" can't empty an existing one.
  createFile: (id, path) =>
    request(`/projects/${id}/files/${encodePath(path)}?create=1`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: '',
    }),
  rawUrl: (id, path) => `${BASE}/projects/${id}/raw/${encodePath(path)}`,
  presence: (id) => request(`/projects/${id}/presence`),
  deleteFile: (id, path) => request(`/projects/${id}/files/${encodePath(path)}`, { method: 'DELETE' }),
  deleteFiles: (id, paths) =>
    request(`/projects/${id}/files/delete-many`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths }),
    }),
  createFolder: (id, path) =>
    request(`/projects/${id}/folders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    }),
  renameFile: (id, oldPath, newPath) =>
    request(`/projects/${id}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ oldPath, newPath }),
    }),
  uploadFile: (id, file, folder) => {
    const form = new FormData();
    form.append('file', file);
    const qs = folder ? `?folder=${encodeURIComponent(folder)}` : '';
    return request(`/projects/${id}/upload${qs}`, { method: 'POST', body: form });
  },

  compile: (id) => request(`/projects/${id}/compile`, { method: 'POST' }),
  pdfUrl: (id) => `${BASE}/projects/${id}/pdf?t=${Date.now()}`,

  searchProject: (id, q) => request(`/projects/${id}/search?q=${encodeURIComponent(q)}`),

  synctexToSource: (id, page, x, y) =>
    request(`/projects/${id}/synctex/to-source`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page, x, y }),
    }),
  synctexToPdf: (id, file, line) =>
    request(`/projects/${id}/synctex/to-pdf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file, line }),
    }),
  listVersions: (id) => request(`/projects/${id}/versions`),
  saveVersion: (id, label) =>
    request(`/projects/${id}/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label }),
    }),
  renameVersion: (id, versionId, label) =>
    request(`/projects/${id}/versions/${versionId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label }),
    }),
  restoreVersion: (id, versionId) => request(`/projects/${id}/versions/${versionId}/restore`, { method: 'POST' }),
  listSnapshotFiles: (id, versionId) => request(`/projects/${id}/versions/${versionId}/files`),
  readSnapshotFile: (id, versionId, path) =>
    request(`/projects/${id}/versions/${versionId}/file?path=${encodeURIComponent(path)}`),

  gitStatus: (id) => request(`/projects/${id}/git/status`),
  gitCommit: (id, message) =>
    request(`/projects/${id}/git/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    }),
  setGitRemote: (id, url, token) =>
    request(`/projects/${id}/git/remote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, token }),
    }),
  gitPush: (id) => request(`/projects/${id}/git/push`, { method: 'POST' }),
  gitPull: (id) => request(`/projects/${id}/git/pull`, { method: 'POST' }),

  recentEditors: (id, path) => request(`/projects/${id}/recent-editors/${encodePath(path)}`),

  listComments: (id, filePath) =>
    request(`/projects/${id}/comments${filePath ? `?file=${encodeURIComponent(filePath)}` : ''}`),
  createComment: (id, filePath, anchor, text) =>
    request(`/projects/${id}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath, anchor, text }),
    }),
  replyToComment: (id, threadId, text) =>
    request(`/projects/${id}/comments/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    }),
  resolveComment: (id, threadId, resolved) =>
    request(`/projects/${id}/comments/${threadId}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolved }),
    }),
  deleteComment: (id, threadId) => request(`/projects/${id}/comments/${threadId}`, { method: 'DELETE' }),

  listSuggestions: (id, filePath) =>
    request(`/projects/${id}/suggestions${filePath ? `?file=${encodeURIComponent(filePath)}` : ''}`),
  createSuggestion: (id, filePath, type, anchor) =>
    request(`/projects/${id}/suggestions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath, type, anchor }),
    }),
  deleteSuggestion: (id, suggestionId) =>
    request(`/projects/${id}/suggestions/${suggestionId}`, { method: 'DELETE' }),

  listChat: (id, after) => request(`/projects/${id}/chat${after ? `?after=${encodeURIComponent(after)}` : ''}`),
  sendChat: (id, text) =>
    request(`/projects/${id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    }),
};
