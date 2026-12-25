import { useEffect, useState } from 'react';
import Dashboard from './pages/Dashboard.jsx';
import ProjectView from './pages/ProjectView.jsx';
import LoginPage from './pages/LoginPage.jsx';
import LinkDevicePage from './pages/LinkDevicePage.jsx';
import { authApi } from './lib/auth.js';
import { api } from './api.js';
import { withTransition } from './lib/motion.js';
import DialogHost from './components/DialogHost.jsx';

// The open paper lives in the URL hash so a reload, the back button and a
// pasted link all land on it. A hash rather than a path: it needs no server
// fallback route and is indifferent to the subpath the app is mounted under.
function projectFromHash() {
  const match = /^#\/project\/([\w-]+)$/.exec(window.location.hash);
  return match ? match[1] : null;
}

export default function App() {
  const [openProjectId, setOpenProjectId] = useState(projectFromHash);
  const [notice, setNotice] = useState('');
  const [user, setUser] = useState(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [linkCode, setLinkCode] = useState(() => new URLSearchParams(window.location.search).get('link'));

  useEffect(() => {
    authApi
      .me()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setCheckingAuth(false));
  }, []);

  useEffect(() => {
    const onHash = () => withTransition(() => setOpenProjectId(projectFromHash()));
    // Any request answered 401 means the session ended elsewhere (password
    // changed, signed out everywhere, account disabled). Showing the login
    // page beats a workspace where every action fails.
    const onSignedOut = () => setUser(null);
    window.addEventListener('hashchange', onHash);
    window.addEventListener('quireloop:signed-out', onSignedOut);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('quireloop:signed-out', onSignedOut);
    };
  }, []);

  // ?join=TOKEN survives the login flow (it's the same page, no redirect) —
  // once we know who's authenticated, redeem it and drop straight into the
  // project, same as clicking it from the dashboard.
  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const token = params.get('join');
    if (!token) return;
    api
      .joinShareLink(token)
      .then(({ projectId }) => openProject(projectId))
      .catch((err) => setNotice(err.message || 'That invite link no longer works.'))
      .finally(() => {
        params.delete('join');
        const rest = params.toString();
        const url = window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash;
        window.history.replaceState({}, '', url);
      });
  }, [user]);

  function openProject(id, reason) {
    const url = window.location.pathname + window.location.search + (id ? `#/project/${id}` : '');
    // pushState, so Back returns from a paper to the list instead of leaving.
    if (id) window.history.pushState({}, '', url);
    else window.history.replaceState({}, '', url);
    setNotice(typeof reason === 'string' ? reason : '');
    withTransition(() => setOpenProjectId(id));
  }

  function handleLogout() {
    setUser(null);
    openProject(null);
  }

  if (checkingAuth) return null;

  let page;
  if (!user) {
    page = <LoginPage onAuthenticated={(u) => withTransition(() => setUser(u))} />;
  } else if (linkCode) {
    page = (
      <LinkDevicePage
        code={linkCode}
        onDone={() => {
          window.history.replaceState({}, '', window.location.pathname);
          setLinkCode(null);
        }}
      />
    );
  } else if (openProjectId) {
    page = <ProjectView projectId={openProjectId} onBack={(reason) => openProject(null, reason)} user={user} />;
  } else {
    page = <Dashboard
        onOpen={(id) => openProject(id)}
        user={user}
        onLogout={handleLogout}
        onUserUpdate={setUser}
        notice={notice}
        onDismissNotice={() => setNotice('')}
      />;
  }

  return (
    <>
      {page}
      <DialogHost />
    </>
  );
}
