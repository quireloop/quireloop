import { useEffect, useState } from 'react';
import { adminApi } from '../lib/auth.js';
import { backupApi } from '../api.js';

// The folder on this host a member may browse and open projects from. Left
// blank, Quireloop works it out from their email (<home base>/<username>) —
// this is the override for when that convention doesn't match, which is the
// normal case whenever the account email isn't the unix username.
function HomeDirField({ user, onSaved }) {
  const [value, setValue] = useState(user.homeDir ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const derived = user.resolvedHomeDir;
  const dirty = value.trim() !== (user.homeDir ?? '');

  // A server account's folder is its UNIX home, re-read from the host on every
  // login — anything typed here would be overwritten, so show it read-only
  // rather than offering an edit that silently doesn't stick.
  if (user.unixUser) {
    return (
      <div style={{ minWidth: 200, fontSize: 12, fontFamily: 'monospace', color: 'var(--text-muted)' }}>
        {derived || '—'}
        <div style={{ fontFamily: 'inherit', fontSize: 11 }}>home of {user.unixUser} on this server</div>
      </div>
    );
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      await adminApi.setUserHomeDir(user.id, value.trim());
      await onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: 2, minWidth: 200 }}>
      <div style={{ display: 'flex', gap: 4 }}>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && dirty && save()}
          placeholder={derived || 'none'}
          aria-label={`Server folder for ${user.email}`}
          style={{ flex: 1, padding: 4, fontSize: 12, fontFamily: 'monospace' }}
        />
        {dirty && (
          <button onClick={save} disabled={busy} style={{ fontSize: 12 }}>
            Save
          </button>
        )}
      </div>
      {error ? (
        <span style={{ fontSize: 11, color: 'crimson' }}>{error}</span>
      ) : (
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          {user.homeDir
            ? 'set explicitly'
            : derived
              ? 'detected automatically'
              : 'no server folder — this member sees no "Open a Folder" button'}
          {!user.homeDir && !derived && user.suggestedHomeDir && (
            <>
              {' · '}
              <button type="button" className="link-button" style={{ fontSize: 11 }} onClick={() => setValue(user.suggestedHomeDir)}>
                Use {user.suggestedHomeDir}
              </button>
            </>
          )}
        </span>
      )}
    </div>
  );
}

function UsersSection({ currentUserId }) {
  const [users, setUsers] = useState([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null);

  async function refresh() {
    try {
      setUsers(await adminApi.listUsers());
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function toggleDisabled(u) {
    setError('');
    setBusyId(u.id);
    try {
      if (u.disabled) await adminApi.enableUser(u.id);
      else await adminApi.disableUser(u.id);
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div>
      {error && <p style={{ color: 'crimson', fontSize: 13 }}>{error}</p>}
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: 'left', color: 'var(--text-muted)' }}>
            <th style={{ padding: '4px 6px', borderBottom: '1px solid var(--border)' }}>Email</th>
            <th style={{ padding: '4px 6px', borderBottom: '1px solid var(--border)' }}>Role</th>
            <th style={{ padding: '4px 6px', borderBottom: '1px solid var(--border)' }}>Created</th>
            <th style={{ padding: '4px 6px', borderBottom: '1px solid var(--border)' }} title="The folder on this server this member can browse and open projects from">
              Server folder
            </th>
            <th style={{ padding: '4px 6px', borderBottom: '1px solid var(--border)' }}></th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td style={{ padding: '6px' }}>
                {u.unixUser || u.email}
                {u.unixUser && (
                  <span
                    style={{
                      marginLeft: 6,
                      fontSize: 11,
                      padding: '1px 5px',
                      borderRadius: 4,
                      background: 'var(--accent-bg)',
                      color: 'var(--text-muted)',
                    }}
                    title="Authenticates against this server's own accounts"
                  >
                    server
                  </span>
                )}
                {u.disabled && (
                  <span style={{ marginLeft: 6, fontSize: 11, color: 'crimson' }}>disabled</span>
                )}
              </td>
              <td style={{ padding: '6px' }}>{u.role}</td>
              <td style={{ padding: '6px', color: 'var(--text-muted)' }}>
                {u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '—'}
              </td>
              <td style={{ padding: '6px' }}>
                <HomeDirField user={u} onSaved={refresh} />
              </td>
              <td style={{ padding: '6px', textAlign: 'right' }}>
                {u.id !== currentUserId && (
                  <button
                    onClick={() => toggleDisabled(u)}
                    disabled={busyId === u.id}
                    style={{ fontSize: 12, color: u.disabled ? undefined : 'crimson' }}
                  >
                    {u.disabled ? 'Enable' : 'Disable'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {users.length === 0 && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>No users.</p>}
    </div>
  );
}

function InvitesSection() {
  const [invites, setInvites] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [lastCode, setLastCode] = useState(null);
  const [copied, setCopied] = useState(false);

  async function refresh() {
    try {
      setInvites(await adminApi.listInvites());
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function handleCreate() {
    setError('');
    setBusy(true);
    setCopied(false);
    try {
      const { code } = await adminApi.createInvite();
      setLastCode(code);
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(code) {
    setError('');
    try {
      await adminApi.revokeInvite(code);
      await refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  function inviteUrl(code) {
    return `${window.location.origin}/?invite=${code}`;
  }

  async function handleCopy(code) {
    try {
      await navigator.clipboard.writeText(inviteUrl(code));
      setCopied(true);
    } catch {
      // clipboard API unavailable — the URL is still shown for manual copy
    }
  }

  return (
    <div>
      <button onClick={handleCreate} disabled={busy} style={{ fontSize: 13, marginBottom: 8 }}>
        {busy ? 'Generating…' : 'Generate invite'}
      </button>
      {error && <p style={{ color: 'crimson', fontSize: 13 }}>{error}</p>}
      {lastCode && (
        <div
          style={{
            padding: 8,
            marginBottom: 8,
            background: 'var(--accent-bg)',
            borderRadius: 6,
            fontSize: 12,
            display: 'grid',
            gap: 4,
          }}
        >
          <div>
            Code: <strong>{lastCode}</strong>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input readOnly value={inviteUrl(lastCode)} style={{ flex: 1, padding: 4, fontSize: 11 }} />
            <button onClick={() => handleCopy(lastCode)} style={{ fontSize: 11 }}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}
      <div style={{ display: 'grid', gap: 6 }}>
        {invites.map((i) => (
          <div
            key={i.code}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: 12,
              padding: '4px 0',
              borderBottom: '1px solid var(--border)',
            }}
          >
            <span>
              <code>{i.code}</code>{' '}
              {i.usedBy ? (
                <span style={{ color: 'var(--text-muted)' }}>used</span>
              ) : (
                <span style={{ color: 'seagreen' }}>unused</span>
              )}
            </span>
            {!i.usedBy && (
              <button onClick={() => handleRevoke(i.code)} style={{ fontSize: 11, color: 'crimson' }}>
                Revoke
              </button>
            )}
          </div>
        ))}
        {invites.length === 0 && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>No invites yet.</p>}
      </div>
    </div>
  );
}

function BackupSection() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    backupApi.status().then(setStatus).catch((err) => setError(err.message));
  }, []);

  if (error) return <p style={{ fontSize: 12, color: 'crimson' }}>{error}</p>;
  if (!status) return <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading…</p>;
  const when = status.lastRun && new Date(status.lastRun).toLocaleString();
  return (
    <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
      {!status.lastRun && <p style={{ margin: 0, color: 'crimson' }}>⚠ No backup has ever finished on this server.</p>}
      {status.lastRun && status.stale && (
        <p style={{ margin: 0, color: 'crimson' }}>⚠ The last backup is more than an hour old ({when}).</p>
      )}
      {status.lastRun && !status.stale && <p style={{ margin: 0 }}>✅ Last backup: {when}</p>}
      {status.snapshots != null && <p style={{ margin: 0 }}>Copies kept: {status.snapshots}</p>}
      {status.cloud && <p style={{ margin: 0 }}>Off-site copy: {status.cloud}</p>}
      <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
        Set up by scripts/quireloop-backup.sh; see the admin guide. This page only reports what that job last did.
      </p>
    </div>
  );
}

function AssistantSection() {
  const [settings, setSettings] = useState(null);
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState('');
  const [ollamaModel, setOllamaModel] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const s = await adminApi.getSettings();
      setSettings(s);
      setModel(s.assistantModel || '');
      setOllamaBaseUrl(s.ollamaBaseUrl || '');
      setOllamaModel(s.ollamaModel || '');
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function save(patch) {
    setError('');
    setStatus('');
    setBusy(true);
    try {
      await adminApi.saveSettings(patch);
      setKey('');
      setStatus('Saved — takes effect immediately, no restart needed.');
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!settings) return <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{error || 'Loading…'}</p>;

  return (
    <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
      <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
        Each member sets their own AI assistant provider in their own Account settings — this is only a{' '}
        <strong>server-wide fallback</strong> used for anyone who hasn&apos;t configured their own. Paste an API
        key from{' '}
        <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
          console.anthropic.com
        </a>{' '}
        and/or point at a shared Ollama server. If you set a key here, usage is billed to this key for every
        member who relies on the fallback. Claude Pro/Max subscriptions don&apos;t include API access — an API
        key is a separate pay-as-you-go account.
      </p>
      {settings.keyFromEnv ? (
        <p style={{ margin: 0, fontSize: 12 }}>
          ✅ Key is set via environment variable — that takes precedence, so this field is disabled.
        </p>
      ) : settings.anthropicApiKey ? (
        <p style={{ margin: 0, fontSize: 12 }}>
          ✅ Assistant enabled with key <code>{settings.anthropicApiKey}</code>{' '}
          <button
            style={{ fontSize: 11, marginLeft: 6, color: 'crimson' }}
            disabled={busy}
            onClick={() => save({ anthropicApiKey: '' })}
          >
            Remove key
          </button>
        </p>
      ) : (
        <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>Assistant is currently disabled — no key set.</p>
      )}
      {!settings.keyFromEnv && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) save({ anthropicApiKey: key.trim() });
          }}
          style={{ display: 'flex', gap: 6 }}
        >
          <input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="sk-ant-…" aria-label="sk-ant-…"
            style={{ flex: 1, padding: 6, fontSize: 12 }}
          />
          <button type="submit" disabled={busy || !key.trim()} style={{ fontSize: 12 }}>
            Save key
          </button>
        </form>
      )}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        Model
        <select
          value={model}
          disabled={busy}
          onChange={(e) => {
            setModel(e.target.value);
            save({ assistantModel: e.target.value });
          }}
          style={{ fontSize: 12 }}
        >
          <option value="claude-opus-4-8">Claude Opus 4.8 (best, default)</option>
          <option value="claude-sonnet-5">Claude Sonnet 5 (cheaper)</option>
          <option value="claude-haiku-4-5">Claude Haiku 4.5 (cheapest)</option>
        </select>
      </label>

      <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '4px 0' }} />
      <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
        Shared Ollama fallback (e.g. an instance running on this server) — optional, independent of the key
        above.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save({ ollamaBaseUrl: ollamaBaseUrl.trim(), ollamaModel: ollamaModel.trim() });
        }}
        style={{ display: 'grid', gap: 6 }}
      >
        <input
          value={ollamaBaseUrl}
          onChange={(e) => setOllamaBaseUrl(e.target.value)}
          placeholder="http://localhost:11434" aria-label="http://localhost:11434"
          style={{ padding: 6, fontSize: 12 }}
        />
        <input
          value={ollamaModel}
          onChange={(e) => setOllamaModel(e.target.value)}
          placeholder="Default model (optional; members choose from a list)" aria-label="Default model (optional; members choose from a list)"
          style={{ padding: 6, fontSize: 12 }}
        />
        <button type="submit" disabled={busy} style={{ fontSize: 12 }}>
          Save Ollama fallback
        </button>
      </form>

      {status && <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>{status}</p>}
      {error && <p style={{ margin: 0, fontSize: 12, color: 'crimson' }}>{error}</p>}
    </div>
  );
}

export default function AdminPanel({ user, onClose }) {
  const [tab, setTab] = useState('users'); // 'users' | 'invites' | 'assistant'

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'var(--scrim)',
        backdropFilter: 'blur(12px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 20,
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="pop-in"
        style={{
          width: 860,
          maxWidth: '94vw',
          overflowX: 'auto',
          maxHeight: '80vh',
          overflowY: 'auto',
          padding: 20,
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          boxShadow: '0 12px 40px rgba(0,0,0,0.3)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <strong>Admin panel</strong>
          <button onClick={onClose} style={{ fontSize: 13 }}>
            Close
          </button>
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button
            onClick={() => setTab('users')}
            style={{ flex: 1, background: tab === 'users' ? 'var(--accent-bg)' : undefined }}
          >
            Users
          </button>
          <button
            onClick={() => setTab('invites')}
            style={{ flex: 1, background: tab === 'invites' ? 'var(--accent-bg)' : undefined }}
          >
            Invites
          </button>
          <button
            onClick={() => setTab('assistant')}
            style={{ flex: 1, background: tab === 'assistant' ? 'var(--accent-bg)' : undefined }}
          >
            ✨ Assistant
          </button>
          <button
            onClick={() => setTab('backups')}
            style={{ flex: 1, background: tab === 'backups' ? 'var(--accent-bg)' : undefined }}
          >
            Backups
          </button>
        </div>
        {tab === 'users' && <UsersSection currentUserId={user?.id} />}
        {tab === 'invites' && <InvitesSection />}
        {tab === 'assistant' && <AssistantSection />}
        {tab === 'backups' && <BackupSection />}
      </div>
    </div>
  );
}
