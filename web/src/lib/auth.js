import { BASE_PATH } from '../basePath.js';

const BASE = `${BASE_PATH}/api/auth`;

async function request(path, options = {}) {
  const res = await fetch(BASE + path, options);
  if (!res.ok && res.status !== 204) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `request failed: ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function post(path, body) {
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export const authApi = {
  me: () => request('/me'),
  config: () => request('/config'),
  signup: (email, password, inviteCode) => post('/signup', { email, password, inviteCode }),
  login: (email, password) => post('/login', { email, password }),
  loginTwoFactor: (tempToken, code) => post('/login/2fa', { tempToken, code }),
  // PAM checks the password and the code in one conversation, so unlike
  // loginTwoFactor above there is no second round trip.
  loginServerAccount: (username, password, code) => post('/login/server-account', { username, password, code }),
  logout: () => request('/logout', { method: 'POST' }),
  logoutAll: () => request('/logout-all', { method: 'POST' }),
  changePassword: (currentPassword, newPassword) => post('/change-password', { currentPassword, newPassword }),
  setup2fa: () => post('/2fa/setup', {}),
  verify2fa: (code) => post('/2fa/verify', { code }),
  disable2fa: (password) => post('/2fa/disable', { password }),
  getAssistantSettings: () => request('/assistant-settings'),
  saveAssistantSettings: (patch) => post('/assistant-settings', patch),
};

const ADMIN_BASE = `${BASE_PATH}/api/admin`;

async function adminRequest(path, options = {}) {
  const res = await fetch(ADMIN_BASE + path, options);
  if (!res.ok && res.status !== 204) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `request failed: ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function adminPost(path, body) {
  return adminRequest(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

export const adminApi = {
  listUsers: () => adminRequest('/users'),
  disableUser: (id) => adminPost(`/users/${id}/disable`),
  enableUser: (id) => adminPost(`/users/${id}/enable`),
  setUserHomeDir: (id, homeDir) => adminPost(`/users/${id}/home-dir`, { homeDir }),
  listInvites: () => adminRequest('/invites'),
  createInvite: () => adminPost('/invites'),
  revokeInvite: (code) => adminRequest(`/invites/${code}`, { method: 'DELETE' }),
  getSettings: () => adminRequest('/settings'),
  saveSettings: (patch) => adminPost('/settings', patch),
};
