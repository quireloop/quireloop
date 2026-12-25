import { useEffect, useMemo, useRef, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { api, linkApi } from '../api.js';
import { BASE_PATH } from '../basePath.js';
import FileTree from '../components/FileTree.jsx';
import Editor from '../components/Editor.jsx';
import PdfViewer from '../components/PdfViewer.jsx';
import FilePreview from '../components/FilePreview.jsx';
import CompileLogPanel from '../components/CompileLogPanel.jsx';
import OutlinePanel from '../components/OutlinePanel.jsx';
import SymbolPalette from '../components/SymbolPalette.jsx';
import InsertToolbar from '../components/InsertToolbar.jsx';
import { addPackageToText } from '../components/Editor.jsx';
import VersionHistoryPanel from '../components/VersionHistoryPanel.jsx';
import SourceControlPanel from '../components/SourceControlPanel.jsx';
import SearchPanel from '../components/SearchPanel.jsx';
import ShareModal from '../components/ShareModal.jsx';
import CommentsPanel from '../components/CommentsPanel.jsx';
import SuggestionsPanel from '../components/SuggestionsPanel.jsx';
import ChatPanel from '../components/ChatPanel.jsx';
import AssistantPanel from '../components/AssistantPanel.jsx';
import Logo from '../components/Logo.jsx';
import ToolbarMenu, { MenuItem } from '../components/ToolbarMenu.jsx';
import SlidePanel from '../components/SlidePanel.jsx';
import CommandPalette from '../components/CommandPalette.jsx';
import { BackIcon, SearchIcon, SidebarIcon } from '../components/Icons.jsx';
import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { useDismiss } from '../lib/dismiss.js';
import { buildOutline, countWords } from '../lib/outline.js';
import { useTheme, useSidebarOpen } from '../lib/theme.js';
import { parseBibEntries } from '../lib/bibtex.js';
import { collectMacros } from '../lib/editorExtras.js';
import { encodeAnchor, decodeAnchor } from '../lib/commentAnchors.js';

const RECENT_EDITORS_POLL_MS = 8000;
const COMMENTS_POLL_MS = 8000;
const SUGGESTIONS_POLL_MS = 8000;
const CHAT_OPEN_POLL_MS = 4000;
const CHAT_CLOSED_POLL_MS = 15000;
const AUTO_COMPILE_IDLE_MS = 2500;
const AUTO_COMPILE_STORAGE_KEY = 'quireloop:autoCompile';
const SPELLCHECK_STORAGE_KEY = 'quireloop:spellcheck';
const GRAMMAR_STORAGE_KEY = 'quireloop:grammar';
const VIM_MODE_STORAGE_KEY = 'quireloop:vimMode';
const SUGGEST_MODE_STORAGE_KEY = 'quireloop:suggestMode';

// What the pill says, and the longer explanation behind it. "Saved" is only
// ever shown once the server has confirmed the file is on its disk.
const STATUS = {
  connecting: ['Connecting…', 'Connecting to the server'],
  syncing: ['Loading…', 'Getting the latest text from the server'],
  saving: ['Saving…', 'Your last changes are on their way to the server'],
  saved: ['Saved', 'Everything you typed is saved on the server'],
  offline: ['Offline', 'No connection to the server. You can keep writing: changes are kept in this browser and sent when the connection returns.'],
  'offline-unsent': [
    'Offline, not sent yet',
    'No connection to the server. Your latest changes are kept in this browser only, and will be sent when the connection returns. Keep this tab open.',
  ],
  'save-failed': ['Not saved', 'The server could not save this file'],
  ended: ['Closed', 'This file is no longer open for editing here'],
};
const STATUS_OK = new Set(['saved']);
const STATUS_PROBLEM = new Set(['offline', 'offline-unsent', 'save-failed', 'ended']);

const MANIFEST_POLL_MS = 5000;
const TEXT_TYPES = ['tex', 'bib', 'cls', 'sty'];

const SYNC_LABEL = {
  online: 'Synced with server',
  offline: 'Offline — will sync when the server is back',
  error: 'Sync problem — see your projects page',
  'reconnect-needed': 'Connect to the server again',
};

const SIDEBAR_TABS = [
  ['files', 'Files'],
  ['outline', 'Outline'],
  ['git', 'Git'],
  ['search', 'Search'],
];

const THEME_LABEL = {
  light: { name: 'Light', icon: '☀' },
  dark: { name: 'Dark', icon: '🌙' },
  neon: { name: 'Neon', icon: '⚡' },
};
const NEXT_THEME_NAME = { light: 'dark', dark: 'neon', neon: 'light' };

// A phone or a narrow window: three columns side by side leave each one too
// thin to use, so the PDF goes under the editor and the file list starts closed.
function useNarrow() {
  const query = '(max-width: 760px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setNarrow(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

export default function ProjectView({ projectId, onBack, user }) {
  const narrow = useNarrow();
  const [manifest, setManifestState] = useState(null);
  const manifestJsonRef = useRef('');
  // The project is asked for every few seconds; an answer that changes
  // nothing must not re-render the whole workspace.
  function setManifest(next) {
    const json = JSON.stringify(next);
    if (json === manifestJsonRef.current) return;
    manifestJsonRef.current = json;
    setManifestState(next);
  }
  // Counted up to open the current file afresh (after its history was
  // replaced, or this person's access changed) when nothing else about it did.
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [saveError, setSaveError] = useState(null);
  const [notice, setNotice] = useState(null); // { text, download?: { name, text } }
  const [notText, setNotText] = useState(() => new Set());
  const [presence, setPresence] = useState({});
  // Set when the server says the open file was renamed: where it went, and
  // what was typed here that had not been saved when it did.
  const movedRef = useRef(null);
  const carryOverRef = useRef(null);
  const [activePath, setActivePath] = useState(null);
  const [content, setContent] = useState('');
  const [collabStatus, setCollabStatus] = useState('connecting');
  const [syncState, setSyncState] = useState(null);
  const [recentEditors, setRecentEditors] = useState([]);
  const [initialLine, setInitialLine] = useState(null);
  const [pdfUrl, setPdfUrl] = useState(null);
  const [compileResult, setCompileResult] = useState(null);
  const [showLogPanel, setShowLogPanel] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [sidebarTab, setSidebarTab] = useState('files');
  const [showSymbols, setShowSymbols] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [versions, setVersions] = useState([]);
  const [bibEntries, setBibEntries] = useState([]);
  const [theme, cycleTheme] = useTheme();
  const [sidebarOpen, setSidebarOpen] = useSidebarOpen();
  const sidebarPanelRef = useRef(null);
  useEffect(() => {
    if (narrow) sidebarPanelRef.current?.collapse();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow, manifest === null]);
  const shareRef = useRef(null);
  const [editorFontSize, setEditorFontSize] = useState(() => {
    const saved = Number(localStorage.getItem('quireloop:editor-font-size'));
    return saved >= 10 && saved <= 28 ? saved : 14;
  });
  const [insertNote, setInsertNote] = useState('');
  const historyRef = useRef(null);
  const symbolsRef = useRef(null);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const editorRef = useRef(null);
  const pdfViewerRef = useRef(null);
  const handleCompileRef = useRef(() => {});

  // Auto-compile on idle — toggle persisted in localStorage, default off.
  // The debounce timer only fires on real edits: the ref below is set
  // whenever the open file changes so the doc-load-triggered content
  // update right after switching files (or opening the project) doesn't
  // itself count as an edit and kick off a compile.
  const [autoCompile, setAutoCompile] = useState(
    () => localStorage.getItem(AUTO_COMPILE_STORAGE_KEY) === 'true'
  );

  // Spell check (browser-native, toggled via a Compartment — see Editor's
  // setSpellcheck) and vim keybindings (toggled by remounting the editor,
  // simplest correct thing per Editor's [vimMode] effect dep). Both default
  // off and persist per-browser, same pattern as autoCompile above.
  const [spellcheck, setSpellcheck] = useState(
    () => localStorage.getItem(SPELLCHECK_STORAGE_KEY) === 'true'
  );
  const [vimMode, setVimMode] = useState(() => localStorage.getItem(VIM_MODE_STORAGE_KEY) === 'true');
  // Suggest mode ("track changes") — default off, persisted per-browser
  // like autoCompile/spellcheck/vimMode above. Only meaningful for roles
  // that can write; the toolbar toggle and its effect are hidden/no-ops
  // for viewers (see isViewer below).
  const [suggestMode, setSuggestMode] = useState(
    () => localStorage.getItem(SUGGEST_MODE_STORAGE_KEY) === 'true'
  );
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const autoCompileRef = useRef(autoCompile);
  const compilingRef = useRef(false);
  const activePathRef = useRef(activePath);
  const skipNextContentChangeRef = useRef(true);
  const autoCompileTimerRef = useRef(null);
  const pendingAutoCompileRef = useRef(false);

  // Comments — collabHandles is the { ydoc, ytext, view } trio Editor hands
  // up once its Yjs doc exists, needed to encode/decode the relative-
  // position anchors comment threads are attached to.
  const [collabHandles, setCollabHandles] = useState(null);
  const [selectionNonEmpty, setSelectionNonEmpty] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  const [commentThreads, setCommentThreads] = useState([]);

  // Chat — unread count is derived from a per-project "last seen message
  // id" kept in localStorage so it survives a page reload.
  const [showChat, setShowChat] = useState(false);
  const [showAssistant, setShowAssistant] = useState(false);
  const [grammarAvailable, setGrammarAvailable] = useState(false);
  const [grammar, setGrammar] = useState(() => localStorage.getItem(GRAMMAR_STORAGE_KEY) === 'true');
  const [textCopied, setTextCopied] = useState(false);

  useEffect(() => {
    api.grammarConfig().then((cfg) => setGrammarAvailable(cfg.enabled)).catch(() => {});
  }, []);
  // Only a copy of a server paper has a sync state to show.
  useEffect(() => {
    if (!manifest?.sync) return undefined;
    const poll = () =>
      linkApi
        .status()
        .then((status) => setSyncState(status.state))
        .catch(() => setSyncState(null));
    poll();
    const timer = setInterval(poll, 5000);
    return () => clearInterval(timer);
  }, [manifest?.sync]);

  const [chatMessages, setChatMessages] = useState([]);
  const [unreadChat, setUnreadChat] = useState(0);
  const lastSeenChatIdRef = useRef(localStorage.getItem(`quireloop:chat-seen:${projectId}`) || null);

  useEffect(() => {
    api
      .getProject(projectId)
      .then((m) => {
        setManifest(m);
        const textFile = m.files.find((f) => f.path === m.mainFile) ?? m.files.find((f) => TEXT_TYPES.includes(f.type));
        if (textFile) setActivePath(textFile.path);
      })
      .catch((err) => leaveProject(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  function leaveProject(reason) {
    onBack(reason);
  }

  // Co-authors add, rename and delete files, and an owner can change what
  // this person may do. None of that used to reach an open tab until it was
  // reloaded: the file list went stale and a new role never showed.
  useEffect(() => {
    let cancelled = false;
    async function poll() {
      if (document.hidden) return;
      try {
        const [m, who] = await Promise.all([api.getProject(projectId), api.presence(projectId).catch(() => ({}))]);
        if (cancelled) return;
        setManifest(m);
        setPresence((current) => (JSON.stringify(current) === JSON.stringify(who) ? current : who));
      } catch (err) {
        if (cancelled) return;
        if (err.status === 403) leaveProject('You no longer have access to that project.');
        else if (err.status === 404) leaveProject('That project was deleted.');
      }
    }
    const timer = setInterval(poll, MANIFEST_POLL_MS);
    document.addEventListener('visibilitychange', poll);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // The open file went away under this tab (someone renamed or deleted it).
  useEffect(() => {
    if (!manifest || !activePath) return;
    if (manifest.files.some((f) => f.path === activePath)) return;
    const moved = movedRef.current;
    if (moved?.from === activePath && manifest.files.some((f) => f.path === moved.to)) {
      movedRef.current = null;
      setNotice({ text: `"${activePath}" was renamed to "${moved.to}".` });
      setActivePath(moved.to);
      // They were typing in it a moment ago; put the cursor back.
      setTimeout(() => editorRef.current?.focus?.(), 150);
      return;
    }
    const next = manifest.files.find((f) => f.path === manifest.mainFile) ?? manifest.files.find((f) => TEXT_TYPES.includes(f.type));
    setNotice({ text: `"${activePath}" was renamed or deleted, so it was closed here.` });
    setContent('');
    setActivePath(next ? next.path : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manifest?.files]);

  useEffect(() => {
    localStorage.setItem(AUTO_COMPILE_STORAGE_KEY, String(autoCompile));
    autoCompileRef.current = autoCompile;
  }, [autoCompile]);

  useEffect(() => {
    localStorage.setItem(SPELLCHECK_STORAGE_KEY, String(spellcheck));
    editorRef.current?.setSpellcheck(spellcheck);
  }, [spellcheck]);
  useEffect(() => {
    localStorage.setItem(GRAMMAR_STORAGE_KEY, String(grammar));
    editorRef.current?.setGrammar(grammar && grammarAvailable);
  }, [grammar, grammarAvailable]);

  // For pasting into a writing tool outside Quireloop, which would otherwise
  // trip over every LaTeX command.
  async function copyPlainText() {
    const source = editorRef.current?.getText?.() ?? '';
    const { text } = await api.plainText(projectId, source);
    await navigator.clipboard.writeText(text);
    setTextCopied(true);
    setTimeout(() => setTextCopied(false), 1500);
  }

  useEffect(() => {
    localStorage.setItem(VIM_MODE_STORAGE_KEY, String(vimMode));
  }, [vimMode]);

  useEffect(() => {
    localStorage.setItem(SUGGEST_MODE_STORAGE_KEY, String(suggestMode));
    editorRef.current?.setSuggestMode(suggestMode);
  }, [suggestMode]);

  useEffect(() => {
    activePathRef.current = activePath;
    // The next content update for the newly-opened file is the doc
    // loading in, not a user edit — don't let it start the idle timer.
    skipNextContentChangeRef.current = true;
  }, [activePath]);

  // Idle-triggered auto-compile: debounce every content change, and if a
  // compile is already in flight when the timer fires, remember to run
  // one more once it finishes rather than dropping the edit on the floor.
  useEffect(() => {
    if (skipNextContentChangeRef.current) {
      skipNextContentChangeRef.current = false;
      return;
    }
    if (!autoCompileRef.current) return;
    if (autoCompileTimerRef.current) clearTimeout(autoCompileTimerRef.current);
    autoCompileTimerRef.current = setTimeout(() => {
      if (compilingRef.current) {
        pendingAutoCompileRef.current = true;
      } else {
        handleCompile();
      }
    }, AUTO_COMPILE_IDLE_MS);
    return () => {
      if (autoCompileTimerRef.current) clearTimeout(autoCompileTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content]);

  // Re-apply the last compile's problems to the editor whenever the open
  // file changes (Editor remounts per file, so its diagnostics reset).
  useEffect(() => {
    if (!compileResult) return;
    applyDiagnosticsToEditor(compileResult.problems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, compileResult]);

  // Every \label in the paper, for \ref{} autocomplete. Asked again when the
  // file list changes or another file is opened, which is when labels made in
  // the file just left need to be known to the next one.
  const [labels, setLabels] = useState([]);
  useEffect(() => {
    if (!manifest) return undefined;
    let cancelled = false;
    api
      .searchProject(projectId, '\\label{')
      .then((res) => {
        if (cancelled) return;
        const found = [];
        for (const match of res.matches ?? []) {
          for (const m of (match.preview ?? '').matchAll(/\\label\{([^}]+)\}/g)) found.push({ label: m[1], file: match.file });
        }
        setLabels(found);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, manifest?.files, activePath]);

  // Powers \cite{} autocomplete — re-parsed whenever the project's file
  // list changes (a .bib was added, removed, or the active one saved a new
  // manifest entry). The file's own edits mid-session aren't picked up
  // until the next manifest refresh, which is fine for an autocomplete list.
  useEffect(() => {
    const bibFiles = (manifest?.files ?? []).filter((f) => f.type === 'bib');
    if (bibFiles.length === 0) {
      setBibEntries([]);
      return;
    }
    let cancelled = false;
    Promise.all(bibFiles.map((f) => api.readFile(projectId, f.path).catch(() => ''))).then((texts) => {
      if (!cancelled) setBibEntries(texts.flatMap(parseBibEntries));
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, manifest?.files]);

  // Attribution — who's recently touched the file currently open, polled
  // rather than pushed since it's a nice-to-have, not something that needs
  // to be instant.
  useEffect(() => {
    if (!activePath) {
      setRecentEditors([]);
      return;
    }
    let cancelled = false;
    function poll() {
      api
        .recentEditors(projectId, activePath)
        .then((list) => !cancelled && setRecentEditors(list))
        .catch(() => {});
    }
    poll();
    const timer = setInterval(poll, RECENT_EDITORS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, activePath]);

  // Comment threads for the open file — polled so collaborators see new
  // comments/replies without a refresh, same pattern as recentEditors above.
  useEffect(() => {
    if (!activePath) {
      setCommentThreads([]);
      return;
    }
    let cancelled = false;
    function poll() {
      api
        .listComments(projectId, activePath)
        .then((list) => !cancelled && setCommentThreads(list))
        .catch(() => {});
    }
    poll();
    const timer = setInterval(poll, COMMENTS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, activePath]);

  // Suggestion records for the open file — polled the same way as
  // comments so collaborators see new/accepted/rejected suggestions
  // without a refresh.
  useEffect(() => {
    if (!activePath) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    function poll() {
      api
        .listSuggestions(projectId, activePath)
        .then((list) => !cancelled && setSuggestions(list))
        .catch(() => {});
    }
    poll();
    const timer = setInterval(poll, SUGGESTIONS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, activePath]);

  // Decode each thread's Yjs relative-position anchor against the live doc
  // and push the resulting ranges into the editor as highlight decorations
  // — recomputed whenever the thread list changes or the doc's content
  // changes (cheap: relative positions resolve in O(1) against the doc).
  useEffect(() => {
    if (!collabHandles) return;
    const ranges = commentThreads
      .map((t) => {
        const range = decodeAnchor(collabHandles.ydoc, t.anchor);
        return range && { ...range, resolved: t.resolved };
      })
      .filter(Boolean);
    editorRef.current?.setCommentRanges(ranges);
  }, [collabHandles, commentThreads, content]);

  // Same decode as comments above, but for pending suggestions: resolves
  // each anchor to a live range, reads the anchored text straight out of
  // `content` (kept in sync with the doc by Editor's onChange), and drops
  // — rather than flagging as orphaned — any suggestion whose anchor no
  // longer resolves, per the design (an insert suggestion whose range
  // vanished has nothing left to accept/reject; same for a delete
  // suggestion whose range was itself deleted by someone else).
  const suggestionsWithText = useMemo(() => {
    if (!collabHandles) return [];
    return suggestions
      .map((s) => {
        const range = decodeAnchor(collabHandles.ydoc, s.anchor);
        if (!range) return null;
        return { ...s, from: range.from, to: range.to, text: content.slice(range.from, range.to) };
      })
      .filter(Boolean);
  }, [suggestions, collabHandles, content]);

  // Push the resolved suggestion ranges into the editor as decorations —
  // same pattern as the comment-highlight effect above.
  useEffect(() => {
    if (!collabHandles) return;
    editorRef.current?.setSuggestionRanges(
      suggestionsWithText.map((s) => ({ from: s.from, to: s.to, type: s.type }))
    );
  }, [collabHandles, suggestionsWithText]);

  // Chat — polls faster while the panel is open (so an active conversation
  // feels live) and slower while closed (just enough to keep the unread
  // badge current).
  useEffect(() => {
    let cancelled = false;
    function poll() {
      api
        .listChat(projectId, null)
        .then((list) => {
          if (cancelled) return;
          setChatMessages(list);
          if (!showChat && list.length > 0) {
            const lastSeen = lastSeenChatIdRef.current;
            const idx = lastSeen ? list.findIndex((m) => m.id === lastSeen) : -1;
            setUnreadChat(idx === -1 ? list.length : list.length - idx - 1);
          }
        })
        .catch(() => {});
    }
    poll();
    const timer = setInterval(poll, showChat ? CHAT_OPEN_POLL_MS : CHAT_CLOSED_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, showChat]);

  useEffect(() => {
    if (showChat && chatMessages.length > 0) {
      const lastId = chatMessages[chatMessages.length - 1].id;
      lastSeenChatIdRef.current = lastId;
      localStorage.setItem(`quireloop:chat-seen:${projectId}`, lastId);
      setUnreadChat(0);
    }
  }, [showChat, chatMessages, projectId]);

  const isViewer = manifest?.yourRole === 'viewer';
  const activeFile = manifest?.files.find((f) => f.path === activePath);
  // Figures and PDFs are shown, not opened as text: as text they came back
  // from the first save as garbage.
  const showsPreview = Boolean(activePath) && (activeFile?.type === 'image' || notText.has(activePath));
  const showsEditor = Boolean(activePath) && !showsPreview;
  const texFiles = useMemo(
    () => (manifest?.files ?? []).filter((f) => f.path.endsWith('.tex')).map((f) => f.path).sort(),
    [manifest?.files]
  );

  useDismiss(shareRef, showShare, () => setShowShare(false));
  useDismiss(historyRef, showHistory, () => setShowHistory(false));
  useDismiss(symbolsRef, showSymbols, () => setShowSymbols(false));
  const isOwner = manifest?.ownerId === user?.id;

  // Flags a thread as "orphaned" once its anchor can no longer be resolved
  // against the live doc (the commented text was deleted) — same decode
  // used for the editor highlight decorations above.
  const commentThreadsWithStatus = useMemo(() => {
    if (!collabHandles) return commentThreads.map((t) => ({ ...t, orphaned: false }));
    return commentThreads.map((t) => ({ ...t, orphaned: !decodeAnchor(collabHandles.ydoc, t.anchor) }));
  }, [commentThreads, collabHandles, content]);

  const outline = useMemo(() => buildOutline(content ?? ''), [content]);
  const wordCount = useMemo(() => countWords(content ?? ''), [content]);
  const problemCount = (compileResult?.problems ?? []).length;

  function handleEditorChange(text) {
    setContent(text);
  }

  function handleSelectFile(f) {
    if (f.path === activePath) return;
    setInitialLine(null);
    setContent('');
    setCollabStatus('connecting');
    setActivePath(f.path);
  }

  async function refreshManifest() {
    setManifest(await api.getProject(projectId));
  }

  // A file action that fails says so. These used to fail without a word: the
  // dialog closed and nothing had happened.
  async function fileAction(run) {
    try {
      await run();
    } catch (err) {
      setNotice({ text: err.message, error: true });
      await refreshManifest().catch(() => {});
    }
  }

  const handleUpload = (file, folder) =>
    fileAction(async () => {
      await api.uploadFile(projectId, file, folder);
      await refreshManifest();
    });

  const handleCreate = (name) =>
    fileAction(async () => {
      await api.createFile(projectId, name);
      await refreshManifest();
      setInitialLine(null);
      setContent('');
      setActivePath(name);
    });

  const handleCreateFolder = (path) =>
    fileAction(async () => {
      await api.createFolder(projectId, path);
      await refreshManifest();
    });

  const handleRename = (oldPath, newPath) =>
    fileAction(async () => {
      await api.renameFile(projectId, oldPath, newPath);
      const moved =
        activePath === oldPath ? newPath : activePath?.startsWith(`${oldPath}/`) ? newPath + activePath.slice(oldPath.length) : null;
      // Before the new list arrives, so the open file follows its new name
      // instead of being reported as gone.
      if (moved) setActivePath(moved);
      await refreshManifest();
    });

  function openAnotherIfGone(updated, gone) {
    if (!gone) return;
    const next = updated.files.find((f) => f.path === updated.mainFile) ?? updated.files.find((f) => TEXT_TYPES.includes(f.type));
    setContent('');
    setActivePath(next ? next.path : null);
  }

  const handleDelete = (path) =>
    fileAction(async () => {
      const wasOpen = path === activePath;
      if (wasOpen) setActivePath(null);
      await api.deleteFile(projectId, path);
      const updated = await api.getProject(projectId);
      setManifest(updated);
      openAnotherIfGone(updated, wasOpen);
    });

  const handleDeleteMany = (paths) =>
    fileAction(async () => {
      const wasOpen = Boolean(activePath) && paths.some((p) => activePath === p || activePath.startsWith(`${p}/`));
      if (wasOpen) setActivePath(null);
      const updated = await api.deleteFiles(projectId, paths);
      setManifest(updated);
      openAnotherIfGone(updated, wasOpen);
    });

  // What the editor reports when the server closes the open file for a reason.
  function handleFileGone(movedTo, unsent) {
    if (movedTo) {
      movedRef.current = { from: activePathRef.current, to: movedTo };
      if (unsent) carryOverRef.current = { path: movedTo, update: unsent };
    }
    else {
      // Deleted here in the app, the file list says so a moment later. If it
      // was removed on the server's disk by something else it stays listed,
      // and a dead editor with no explanation is all the person would see.
      const path = activePathRef.current;
      setNotice({ text: `"${path}" is no longer on the server, so it was closed here.`, error: true });
    }
    refreshManifest().catch(() => {});
    // The editor is told just before the rename happens, so the first look
    // can still show the old name.
    setTimeout(() => refreshManifest().catch(() => {}), 400);
  }

  function handleAccessChanged() {
    api
      .getProject(projectId)
      .then((m) => {
        setManifest(m);
        setNotice({ text: m.yourRole === 'viewer' ? 'The owner changed your access: you can now read this project but not edit it.' : 'The owner changed your access: you can now edit this project.' });
        setEditorEpoch((n) => n + 1);
      })
      .catch(() => leaveProject('You no longer have access to that project.'));
  }

  function handleAccessLost() {
    api
      .getProject(projectId)
      // Still allowed in (the sign-in was ended elsewhere and renewed, say).
      .then(() => setEditorEpoch((n) => n + 1))
      .catch((err) => leaveProject(err.status === 404 ? 'That project was deleted.' : 'You no longer have access to that project.'));
  }

  // The file's history was replaced on the server (a version was restored).
  // `unsent` is what was typed here and never reached the server.
  function handleRoomReset(unsent) {
    const path = activePathRef.current;
    if (unsent) {
      setNotice({
        text: `"${path}" was replaced on the server while you had changes that had not been sent.`,
        download: { name: path.split('/').pop(), text: unsent },
        error: true,
      });
    }
    api
      .getProject(projectId)
      .then((m) => {
        setManifest(m);
        setEditorEpoch((n) => n + 1);
      })
      .catch(() => {});
  }

  // After a pull, the manifest (file list) needs a fresh fetch — the
  // collab server already invalidates any live room for the currently-open
  // file so its content updates on its own via the websocket reconnecting,
  // but if that file was removed by the pull entirely we still need to
  // fall back to another one, same as a manual delete.
  async function handlePulled() {
    const updated = await api.getProject(projectId);
    setManifest(updated);
    openAnotherIfGone(updated, Boolean(activePath) && !updated.files.some((f) => f.path === activePath));
  }

  // Maps the compile's flat problem list down to the currently-open file
  // and pushes it into the editor as diagnostics; called both right after
  // a compile finishes and whenever the open file changes.
  function applyDiagnosticsToEditor(problems) {
    const forFile = (problems ?? []).filter((p) => p.file === activePathRef.current);
    editorRef.current?.setDiagnostics(forFile);
  }

  async function handleCompile() {
    setCompiling(true);
    compilingRef.current = true;
    editorRef.current?.setDiagnostics([]);
    try {
      const result = await api.compile(projectId);
      setCompileResult(result);
      applyDiagnosticsToEditor(result.problems);
      if (result.success) {
        setPdfUrl(api.pdfUrl(projectId));
      }
    } finally {
      setCompiling(false);
      compilingRef.current = false;
      if (pendingAutoCompileRef.current) {
        pendingAutoCompileRef.current = false;
        if (autoCompileRef.current) handleCompile();
      }
    }
  }

  handleCompileRef.current = handleCompile;

  // Opening a project shows its PDF straight away instead of an empty
  // preview, once per project opened.
  const compiledOnOpenRef = useRef(null);
  useEffect(() => {
    if (!manifest?.mainFile || compiledOnOpenRef.current === projectId) return;
    compiledOnOpenRef.current = projectId;
    handleCompileRef.current();
  }, [projectId, manifest?.mainFile]);

  // Cmd+S (or Ctrl+S on Windows/Linux) compiles instead of triggering the
  // browser's "Save page" dialog — collaborative edits are already saved
  // continuously via Yjs, so "save" here means "give me a fresh PDF".
  // Cmd/Ctrl+Enter does the same.
  useEffect(() => {
    function onKeyDown(e) {
      const mod = e.metaKey || e.ctrlKey;
      const isCompileShortcut = mod && (e.key.toLowerCase() === 's' || (e.key === 'Enter' && !e.altKey));
      if (!isCompileShortcut) return;
      e.preventDefault();
      if (compilingRef.current) return;
      handleCompileRef.current();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // The sidebar is a real panel, so hiding it collapses it rather than removing
  // it, and any way of collapsing it (the button, dragging) lands in one state.
  useEffect(() => {
    const panel = sidebarPanelRef.current;
    if (!panel) return;
    if (sidebarOpen) panel.expand();
    else panel.collapse();
  }, [sidebarOpen]);

  useEffect(() => {
    function onKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        setShowPalette((v) => !v);
      }
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  async function handleMainFileChange(mainFile) {
    await api.setMainFile(projectId, mainFile);
    await refreshManifest();
    // The PDF on screen came from the old main file.
    handleCompileRef.current();
  }

  async function handleCompilerChange(compiler) {
    await api.setCompiler(projectId, compiler);
    await refreshManifest();
  }

  async function handleClean() {
    await api.clean(projectId);
    setPdfUrl(null);
  }

  // `hint.word` comes from a PDF double-click: the editor lands on that word
  // when it is on or near the line, instead of the start of the line.
  function jumpToSource(file, line, hint) {
    const target = hint?.word ? { line, word: hint.word } : line;
    if (file === activePath) {
      if (hint) editorRef.current?.revealSource(target);
      else editorRef.current?.goToLine(line);
    } else {
      setInitialLine(target);
      setContent('');
      setActivePath(file);
    }
  }

  // Pasted screenshots and dropped image files: upload each into figures/
  // under a name that can't overwrite an existing file (every clipboard
  // paste is called "image.png"), then insert a figure block where the
  // paste or drop happened.
  async function handleImageFiles(files, pos) {
    if (isViewer) return;
    const taken = new Set((manifest?.files ?? []).map((f) => f.path));
    const blocks = [];
    for (const original of files) {
      const ext = (original.name.match(/\.[A-Za-z0-9]+$/)?.[0] ?? `.${original.type.split('/')[1] || 'png'}`).toLowerCase();
      const isClipboardPaste = /^image\.\w+$/i.test(original.name) || !original.name;
      const stem = isClipboardPaste
        ? `pasted-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`
        : original.name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'figure';
      let name = `${stem}${ext}`;
      for (let i = 2; taken.has(`figures/${name}`); i++) name = `${stem}-${i}${ext}`;
      taken.add(`figures/${name}`);
      const file = new File([original], name, { type: original.type });
      const uploaded = await api.uploadFile(projectId, file);
      const label = stem.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase();
      blocks.push(
        [
          '\\begin{figure}[htbp]',
          '  \\centering',
          `  \\includegraphics[width=0.8\\linewidth]{${uploaded.path}}`,
          '  \\caption{}',
          `  \\label{fig:${label}}`,
          '\\end{figure}',
        ].join('\n')
      );
    }
    if (blocks.length > 0) editorRef.current?.replaceRange(pos, pos, `\n${blocks.join('\n\n')}\n`);
    await refreshManifest();
  }

  // User macros for the equation hover preview come from the main file's
  // preamble (where \newcommand usually lives), refreshed on each compile
  // and whenever the main file changes; the open file's own definitions are
  // merged in by the editor itself.
  const mainMacrosRef = useRef({});
  const mainFile = manifest?.mainFile;
  useEffect(() => {
    if (!mainFile) return;
    let cancelled = false;
    api
      .readFile(projectId, mainFile)
      .then((res) => {
        if (cancelled) return;
        const text = typeof res === 'string' ? res : res?.content ?? '';
        mainMacrosRef.current = collectMacros(text);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId, mainFile, compileResult]);

  function handleOutlineJump(line) {
    editorRef.current?.goToLine(line);
  }

  function handleEditorFontSize(size) {
    setEditorFontSize(size);
    localStorage.setItem('quireloop:editor-font-size', String(size));
  }

  function note(message) {
    setInsertNote(message);
    setTimeout(() => setInsertNote((current) => (current === message ? '' : current)), 4000);
  }

  // Adds a package to this file's preamble or, for a chapter file without
  // one, to the main file's. Already there: nothing to do.
  async function ensurePackage(name, { announce = false } = {}) {
    let status = editorRef.current?.addPackage(name) ?? 'no-preamble';
    let where = activePath;
    if (status === 'no-preamble' && mainFile && mainFile !== activePath) {
      where = mainFile;
      const res = await api.readFile(projectId, mainFile);
      const text = typeof res === 'string' ? res : res?.content ?? '';
      const result = addPackageToText(text, name);
      status = result.status;
      if (status === 'added') {
        await api.writeFile(projectId, mainFile, text.slice(0, result.pos) + result.insert + text.slice(result.pos));
      }
    }
    if (status === 'added') note(`Added \\usepackage{${name}} to ${where}`);
    else if (announce && status === 'present') note(`${name} is already loaded in ${where}`);
    else if (status === 'no-preamble') note(`No \\documentclass found: add \\usepackage{${name}} to your main file`);
    return status;
  }

  function handleInsertSnippet(text) {
    editorRef.current?.insertAtCursor(text);
  }

  async function refreshComments() {
    if (!activePath) return;
    setCommentThreads(await api.listComments(projectId, activePath));
  }

  async function handleCreateComment() {
    const view = collabHandles?.view;
    const ytext = collabHandles?.ytext;
    if (!view || !ytext) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    const text = await promptDialog({ title: 'Add a comment', confirmLabel: 'Comment', multiline: true });
    if (!text) return;
    const anchor = encodeAnchor(ytext, from, to);
    await api.createComment(projectId, activePath, anchor, text);
    await refreshComments();
    setShowComments(true);
  }

  function handleSelectThread(thread) {
    if (!collabHandles) return;
    const range = decodeAnchor(collabHandles.ydoc, thread.anchor);
    if (!range) return;
    editorRef.current?.selectRange(range.from, range.to);
  }

  async function handleReplyComment(threadId, text) {
    await api.replyToComment(projectId, threadId, text);
    await refreshComments();
  }

  async function handleResolveComment(threadId, resolved) {
    await api.resolveComment(projectId, threadId, resolved);
    await refreshComments();
  }

  async function handleDeleteComment(threadId) {
    const confirmed = await confirmDialog({ title: 'Delete this comment thread?', confirmLabel: 'Delete', danger: true });
    if (!confirmed) return;
    await api.deleteComment(projectId, threadId);
    await refreshComments();
  }

  async function refreshSuggestions() {
    if (!activePath) return;
    setSuggestions(await api.listSuggestions(projectId, activePath));
  }

  // Fired by Editor whenever suggest mode rewrites a user edit into a
  // pending suggestion — see the transactionFilter/updateListener pair in
  // Editor.jsx for why this arrives post-sync (ytext already has the
  // edit, so encodeAnchor's indices are valid).
  async function handleSuggestedChange(change) {
    const ytext = collabHandles?.ytext;
    if (!ytext || !activePath) return;
    const anchor = encodeAnchor(ytext, change.from, change.to);
    await api.createSuggestion(projectId, activePath, change.type, anchor);
    await refreshSuggestions();
  }

  // After an accept/reject edits the doc, other pending suggestions whose
  // anchored text was inside the removed range collapse to empty — e.g.
  // accepting a deletion that covered someone's pending insertion. Their
  // records would linger forever (nothing left to highlight or act on),
  // so sweep away any same-file record whose anchor no longer spans text.
  // Only called right after our own doc edit, never from the poll: decode
  // uses THIS file's ydoc, so records for other files would always look
  // dead from here.
  async function sweepOrphanedSuggestions() {
    if (!collabHandles || !activePath) return;
    const list = await api.listSuggestions(projectId, activePath);
    const stale = list.filter((s) => {
      const r = decodeAnchor(collabHandles.ydoc, s.anchor);
      return !r || r.from >= r.to;
    });
    await Promise.all(stale.map((s) => api.deleteSuggestion(projectId, s.id).catch(() => {})));
  }

  // Accept/reject both re-decode the anchor immediately before touching
  // the doc, in case it went stale between the panel rendering and the
  // button click (someone else edited nearby, or resolved it already).
  async function handleAcceptSuggestion(suggestion) {
    const range = collabHandles ? decodeAnchor(collabHandles.ydoc, suggestion.anchor) : null;
    if (range && suggestion.type === 'delete') {
      // Accepting a deletion actually removes the anchored text.
      editorRef.current?.replaceRange(range.from, range.to, '');
    }
    // Accepting an insertion just un-marks it — the text is already live.
    await api.deleteSuggestion(projectId, suggestion.id);
    await sweepOrphanedSuggestions();
    await refreshSuggestions();
  }

  async function handleRejectSuggestion(suggestion) {
    const range = collabHandles ? decodeAnchor(collabHandles.ydoc, suggestion.anchor) : null;
    if (range && suggestion.type === 'insert') {
      // Rejecting an insertion removes the text that was staged.
      editorRef.current?.replaceRange(range.from, range.to, '');
    }
    // Rejecting a deletion just un-marks it — the text was never removed.
    await api.deleteSuggestion(projectId, suggestion.id);
    await sweepOrphanedSuggestions();
    await refreshSuggestions();
  }

  async function handleSendChat(text) {
    const message = await api.sendChat(projectId, text);
    setChatMessages((list) => [...list, message]);
  }

  async function refreshVersions() {
    setVersions(await api.listVersions(projectId));
  }

  function handleToggleHistory() {
    setShowHistory((v) => !v);
    if (!showHistory) refreshVersions();
  }

  async function handleSaveVersion(label) {
    await api.saveVersion(projectId, label);
    await refreshVersions();
  }

  async function handleRenameVersion(versionId, label) {
    await api.renameVersion(projectId, versionId, label);
    await refreshVersions();
  }

  async function handleRestoreVersion(versionId) {
    await api.restoreVersion(projectId, versionId);
    const updated = await api.getProject(projectId);
    setManifest(updated);
    setPdfUrl(null);
    setCompileResult(null);
    setContent('');
    const stillExists = updated.files.some((f) => f.path === activePath);
    const nextPath = stillExists
      ? activePath
      : updated.files.find((f) => TEXT_TYPES.includes(f.type))?.path ?? null;
    setActivePath(nextPath);
    await refreshVersions();
    // Shows the restored paper rather than an empty preview.
    handleCompileRef.current();
  }

  async function jumpToPdfAtLine(line, word) {
    if (!activePath || !pdfUrl) return;
    try {
      const result = await api.synctexToPdf(projectId, activePath, line);
      pdfViewerRef.current?.showSyncResult(result, word);
    } catch {
      // no synctex match for this position — ignore
    }
  }

  function handleShowInPdf() {
    return jumpToPdfAtLine(editorRef.current?.getCursorLine() ?? 1, editorRef.current?.getCursorWord());
  }

  const commands = [
    { id: 'compile', label: 'Compile', hint: 'Ctrl Enter', run: handleCompile },
    ...(pdfUrl ? [{ id: 'show-in-pdf', label: 'Show in PDF', hint: 'Ctrl Alt J', run: handleShowInPdf }] : []),
    { id: 'sidebar', label: sidebarOpen ? 'Hide sidebar' : 'Show sidebar', run: () => setSidebarOpen((v) => !v) },
    ...SIDEBAR_TABS.map(([id, label]) => ({
      id: `tab-${id}`,
      label: `Go to ${label}`,
      run: () => {
        setSidebarOpen(true);
        setSidebarTab(id);
      },
    })),
    ...(manifest ? [{ id: 'share', label: 'Share', run: () => setShowShare(true) }] : []),
    { id: 'history', label: 'Version history', run: handleToggleHistory },
    ...(compileResult ? [{ id: 'logs', label: 'Compile log', run: () => setShowLogPanel((v) => !v) }] : []),
    { id: 'comments', label: 'Comments', run: () => setShowComments((v) => !v) },
    { id: 'suggestions', label: 'Suggestions', run: () => setShowSuggestions((v) => !v) },
    { id: 'chat', label: 'Chat', run: () => setShowChat((v) => !v) },
    { id: 'symbols', label: 'Insert symbol', run: () => setShowSymbols((v) => !v) },
    { id: 'auto', label: `${autoCompile ? 'Turn off' : 'Turn on'} auto-compile`, run: () => setAutoCompile((v) => !v) },
    { id: 'theme', label: 'Change theme', run: cycleTheme },
    { id: 'back', label: 'All projects', run: onBack },
    ...(manifest?.files ?? [])
      .map((f) => ({ id: `file-${f.path}`, label: f.path, run: () => handleSelectFile(f) })),
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <div className="workspace-toolbar">
        <button
          className="icon-button"
          onClick={() => setSidebarOpen((v) => !v)}
          title={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
          aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
        >
          <SidebarIcon />
        </button>
        <button className="icon-button" onClick={onBack} title="All projects" aria-label="All projects">
          <BackIcon />
        </button>
        <strong className="workspace-title" title={manifest?.name}>
          {manifest?.name}
        </strong>
        {showsEditor && (
          <span
            className={`status-pill${STATUS_OK.has(collabStatus) ? ' synced' : ''}${STATUS_PROBLEM.has(collabStatus) ? ' problem' : ''}`}
            title={collabStatus === 'save-failed' && saveError ? `Not saved: ${saveError}. Your text is kept in this browser; the server keeps trying.` : STATUS[collabStatus]?.[1]}
            role="status"
            aria-live="polite"
          >
            <i />
            <span>{collabStatus === 'save-failed' && saveError ? `Not saved: ${saveError}` : STATUS[collabStatus]?.[0] ?? collabStatus}</span>
          </span>
        )}
        {syncState && SYNC_LABEL[syncState] && (
          <span className={`status-pill ${syncState === 'online' ? 'synced' : ''}`}>
            <i />
            <span>{SYNC_LABEL[syncState]}</span>
          </span>
        )}
        {isViewer && (
          <span className="status-pill" title="You have view-only access to this project">
            Read-only
          </span>
        )}
        <span className="toolbar-note">{wordCount} words</span>
        {recentEditors.length > 0 && (
          <span className="toolbar-note" title={recentEditors.map((e) => e.email).join(', ')}>
            {recentEditors.map((e) => e.email.split('@')[0]).join(', ')}
          </span>
        )}
        <div className="toolbar-actions">
          <button className="palette-trigger" onClick={() => setShowPalette(true)} title="Search commands and files">
            <SearchIcon />
            <kbd>{navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          <ToolbarMenu label="Menu">
            <MenuItem onClick={() => setAutoCompile((v) => !v)} active={autoCompile} title="Compiles automatically after edits settle">
              Auto-compile
            </MenuItem>
            {manifest && (
              <div style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <span style={{ color: 'var(--text-muted)' }}>Compiler</span>
                <select
                  value={manifest.compiler ?? 'pdflatex'}
                  onChange={(e) => handleCompilerChange(e.target.value)}
                  disabled={isViewer}
                  style={{ fontSize: 13, flex: 1 }}
                >
                  <option value="pdflatex">pdfLaTeX</option>
                  <option value="xelatex">XeLaTeX</option>
                  <option value="lualatex">LuaLaTeX</option>
                </select>
              </div>
            )}
            <MenuItem onClick={handleClean}>Clean aux files</MenuItem>
            <a
              href={api.downloadUrl(projectId)}
              download
              style={{ fontSize: 13, padding: '7px 10px', borderRadius: 'var(--radius-sm)' }}
            >
              Download .zip
            </a>
          </ToolbarMenu>
          <ToolbarMenu
            label="Edit"
            badge={
              (commentThreads.filter((t) => !t.resolved).length > 0 ? 1 : 0) +
              (suggestions.length > 0 ? 1 : 0) +
              (unreadChat > 0 ? 1 : 0)
            }
          >
            {manifest && texFiles.length > 0 && (
              <div
                style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}
                title="The file that is compiled into the PDF. Other .tex files are pulled in by \\input or \\include."
              >
                <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>Main file</span>
                <select
                  value={manifest.mainFile ?? ''}
                  onChange={(e) => handleMainFileChange(e.target.value)}
                  disabled={isViewer}
                  aria-label="Main file"
                  style={{ fontSize: 13, flex: 1, minWidth: 0 }}
                >
                  {!texFiles.includes(manifest.mainFile) && <option value={manifest.mainFile ?? ''}>Choose…</option>}
                  {texFiles.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <MenuItem
              onClick={() => setSpellcheck((v) => !v)}
              active={spellcheck}
              title="Uses your OS/browser dictionary, so it will flag LaTeX commands too"
            >
              Spell check
            </MenuItem>
            {grammarAvailable && (
              <MenuItem
                onClick={() => setGrammar((v) => !v)}
                active={grammar}
                title="Underlines grammar and spelling mistakes in your writing, using this server's own checker"
              >
                Grammar check
              </MenuItem>
            )}
            <MenuItem onClick={copyPlainText} title="Copies this file's text with the LaTeX removed, ready to paste into another writing tool">
              {textCopied ? 'Copied' : 'Copy text without LaTeX'}
            </MenuItem>
            <MenuItem onClick={() => setVimMode((v) => !v)} active={vimMode}>
              Vim keybindings
            </MenuItem>
            <MenuItem onClick={() => setShowSymbols(true)} active={showSymbols}>
              Insert symbol
            </MenuItem>
            {pdfUrl && <MenuItem onClick={handleShowInPdf}>Show in PDF</MenuItem>}
            <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />
            {!isViewer && (
              <MenuItem
                onClick={() => setSuggestMode((v) => !v)}
                active={suggestMode}
                title="Your edits become pending suggestions others can accept or reject"
              >
                Suggest mode
              </MenuItem>
            )}
            <MenuItem onClick={() => setShowSuggestions((v) => !v)} active={showSuggestions}>
              Suggestions{suggestions.length > 0 ? ` (${suggestions.length})` : ''}
            </MenuItem>
            <MenuItem
              onClick={handleCreateComment}
              disabled={!selectionNonEmpty}
              title={selectionNonEmpty ? 'Comment on the selected text' : 'Select some text to comment on it'}
            >
              Comment on selection
            </MenuItem>
            <MenuItem onClick={() => setShowComments((v) => !v)} active={showComments}>
              Comments{commentThreads.filter((t) => !t.resolved).length > 0 ? ` (${commentThreads.filter((t) => !t.resolved).length})` : ''}
            </MenuItem>
            <MenuItem onClick={() => setShowChat((v) => !v)} active={showChat}>
              Chat{unreadChat > 0 ? ` (${unreadChat})` : ''}
            </MenuItem>
            <MenuItem onClick={() => setShowAssistant((v) => !v)} active={showAssistant} title="Ask about your paper, fix LaTeX, draft passages">
              ✨ Assistant
            </MenuItem>
          </ToolbarMenu>
          <div ref={symbolsRef} style={{ display: 'contents' }}>
            {showSymbols && <SymbolPalette onInsert={handleInsertSnippet} onClose={() => setShowSymbols(false)} />}
          </div>

          <button
            className="toolbar-button"
            onClick={cycleTheme}
            title={`Theme: ${THEME_LABEL[theme].name} — click to switch to ${THEME_LABEL[NEXT_THEME_NAME[theme]].name}`}
            aria-label={`Theme: ${THEME_LABEL[theme].name}`}
          >
            {THEME_LABEL[theme].icon}
          </button>

          <div ref={historyRef} style={{ display: 'contents' }}>
            <button className="toolbar-button" onClick={handleToggleHistory}>
              History
            </button>
            {showHistory && (
              <VersionHistoryPanel
                projectId={projectId}
                versions={versions}
                files={manifest?.files ?? []}
                readOnly={isViewer}
                onSave={handleSaveVersion}
                onRename={handleRenameVersion}
                onRestore={handleRestoreVersion}
                onClose={() => setShowHistory(false)}
              />
            )}
          </div>

          <button
            onClick={() => setShowLogPanel((v) => !v)}
            disabled={!compileResult}
            title={compileResult ? "Show this compile's log and errors" : 'Compile to see the log'}
            className="toolbar-button"
            style={{ background: showLogPanel ? 'var(--accent-bg)' : undefined, position: 'relative' }}
          >
            Logs
            {compileResult && problemCount > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: -6,
                  right: -6,
                  background: compileResult.success ? '#e0a030' : '#d64545',
                  color: 'white',
                  borderRadius: 8,
                  fontSize: 10,
                  padding: '1px 5px',
                  lineHeight: 1.4,
                }}
              >
                {problemCount}
              </span>
            )}
          </button>

          {manifest && (
            <div ref={shareRef} style={{ display: 'contents' }}>
              <button
                className="toolbar-button"
                onClick={() => setShowShare((v) => !v)}
                style={{ background: showShare ? 'var(--accent-bg)' : undefined }}
                title="Share this project with people on this server, or by link"
              >
                Share
              </button>
              {showShare && (
                <ShareModal
                  manifest={manifest}
                  isOwner={manifest.ownerId === user?.id}
                  onClose={() => setShowShare(false)}
                  onUpdated={setManifest}
                />
              )}
            </div>
          )}

          <button
            onClick={handleCompile}
            disabled={compiling}
            className={`compile-button${compiling ? ' compiling' : ''}`}
            title="Compile (Cmd/Ctrl+S or Cmd/Ctrl+Enter)"
          >
            {compiling ? 'Compiling' : 'Compile'}
          </button>
        </div>
        <div className={`compile-progress${compiling ? ' active' : ''}`} />
      </div>
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <PanelGroup
          key={narrow ? 'narrow' : 'wide'}
          direction="horizontal"
          autoSaveId={narrow ? 'quireloop-workspace-narrow' : 'quireloop-workspace'}
          className={draggingSplit ? '' : 'panels-animate'}
          style={{ flex: 1, minWidth: 0, minHeight: 0 }}
        >
        <Panel
          ref={sidebarPanelRef}
          id="sidebar"
          order={1}
          defaultSize={narrow ? 60 : 17}
          minSize={narrow ? 40 : 11}
          maxSize={narrow ? 85 : 35}
          collapsible
          onCollapse={() => setSidebarOpen(false)}
          onExpand={() => setSidebarOpen(true)}
        >
        <div className="workspace-sidebar">
          <div className="segmented" style={{ '--count': SIDEBAR_TABS.length, '--index': SIDEBAR_TABS.findIndex(([id]) => id === sidebarTab) }}>
            <i />
            {SIDEBAR_TABS.map(([id, label]) => (
              <button key={id} className={sidebarTab === id ? 'active' : ''} onClick={() => setSidebarTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <div style={{ flex: 1, minHeight: 0 }}>
            {sidebarTab === 'files' && manifest && (
              <FileTree
                files={manifest.files}
                activePath={activePath}
                readOnly={isViewer}
                presence={presence}
                currentUserId={user?.id}
                onSelect={handleSelectFile}
                onUpload={handleUpload}
                onCreate={handleCreate}
                onCreateFolder={handleCreateFolder}
                onRename={handleRename}
                onDelete={handleDelete}
                onDeleteMany={handleDeleteMany}
              />
            )}
            {sidebarTab === 'outline' && <OutlinePanel entries={outline} onJump={handleOutlineJump} />}
            {sidebarTab === 'git' && (
              <SourceControlPanel projectId={projectId} readOnly={isViewer} onPulled={handlePulled} />
            )}
            {sidebarTab === 'search' && <SearchPanel projectId={projectId} onJump={jumpToSource} />}
          </div>
        </div>
        </Panel>
        <PanelResizeHandle className="split-handle" onDragging={setDraggingSplit} />
        <Panel id="workspace" order={2} minSize={40}>
        <PanelGroup
          key={narrow ? 'stacked' : 'side-by-side'}
          direction={narrow ? 'vertical' : 'horizontal'}
          autoSaveId={narrow ? 'quireloop-editor-pdf-stacked' : 'quireloop-editor-pdf-split'}
          style={{ flex: 1, minWidth: 0, minHeight: 0 }}
        >
          <Panel defaultSize={55} minSize={20}>
            <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
              {notice && (
                <div className={`workspace-notice${notice.error ? ' error' : ''}`} role="alert">
                  <span>{notice.text}</span>
                  {notice.download && (
                    <a
                      className="link-button"
                      download={notice.download.name}
                      href={`data:text/plain;charset=utf-8,${encodeURIComponent(notice.download.text)}`}
                    >
                      Download your version
                    </a>
                  )}
                  <button className="link-button" onClick={() => setNotice(null)} aria-label="Dismiss this message">
                    Dismiss
                  </button>
                </div>
              )}
              {showsEditor && (
                <InsertToolbar
                  editor={editorRef}
                  readOnly={isViewer}
                  images={(manifest?.files ?? []).filter((f) => f.type === 'image').map((f) => f.path)}
                  fontSize={editorFontSize}
                  onFontSize={handleEditorFontSize}
                  onNeedPackage={ensurePackage}
                />
              )}
              {insertNote && (
                <div className="insert-note" role="status" style={{ padding: '2px 10px' }}>
                  {insertNote}
                </div>
              )}
              <div style={{ flex: 1, minHeight: 0, '--editor-font-size': `${editorFontSize}px` }}>
                {showsPreview && <FilePreview projectId={projectId} path={activePath} />}
                {!activePath && manifest && (
                  <div className="empty-state">
                    <p>No file is open.</p>
                    <p>{isViewer ? 'Pick a file from the list on the left.' : 'Pick a file from the list on the left, or make a new one there.'}</p>
                  </div>
                )}
                {showsEditor && (
                  <Editor
                    ref={editorRef}
                    key={`${activePath}:${manifest?.collabGeneration ?? 0}:${editorEpoch}`}
                    projectId={projectId}
                    filePath={activePath}
                    collabGeneration={manifest?.collabGeneration ?? 0}
                    initialLine={initialLine}
                    theme={theme}
                    user={user}
                    readOnly={isViewer}
                    spellcheck={spellcheck}
                    grammar={grammar && grammarAvailable}
                    vimMode={vimMode}
                    suggestMode={suggestMode && !isViewer}
                    onChange={handleEditorChange}
                    onStatus={(state, detail) => {
                      setCollabStatus(state);
                      setSaveError(detail ?? null);
                    }}
                    onRoomReset={handleRoomReset}
                    onFileGone={handleFileGone}
                    carryOverRef={carryOverRef}
                    onAccessChanged={handleAccessChanged}
                    onAccessLost={handleAccessLost}
                    onNotText={() => setNotText((current) => new Set(current).add(activePath))}
                    onJumpToPdf={jumpToPdfAtLine}
                    bibEntries={bibEntries}
                    labels={labels}
                    onCollabHandles={setCollabHandles}
                    onSelectionChange={setSelectionNonEmpty}
                    onSuggestedChange={handleSuggestedChange}
                    onImageFiles={handleImageFiles}
                    getMacroSource={() => mainMacrosRef.current}
                  />
                )}
              </div>
              {showLogPanel && compileResult && (
                <CompileLogPanel
                  log={compileResult.log}
                  success={compileResult.success}
                  problems={compileResult.problems}
                  onClose={() => setShowLogPanel(false)}
                  onJump={jumpToSource}
                />
              )}
            </div>
          </Panel>
          <PanelResizeHandle className="split-handle" />
          <Panel defaultSize={45} minSize={15}>
            <PdfViewer ref={pdfViewerRef} url={pdfUrl} projectId={projectId} onJumpToSource={jumpToSource} />
          </Panel>
        </PanelGroup>
        </Panel>
        </PanelGroup>
        <SlidePanel open={showComments} width={300}>
          <CommentsPanel
            threads={commentThreadsWithStatus}
            showResolved={showResolvedComments}
            onToggleShowResolved={() => setShowResolvedComments((v) => !v)}
            currentUserId={user?.id}
            isOwner={isOwner}
            onSelectThread={handleSelectThread}
            onReply={handleReplyComment}
            onResolve={handleResolveComment}
            onDelete={handleDeleteComment}
            onClose={() => setShowComments(false)}
          />
        </SlidePanel>
        <SlidePanel open={showSuggestions} width={300}>
          <SuggestionsPanel
            suggestions={suggestionsWithText}
            canWrite={!isViewer}
            onAccept={handleAcceptSuggestion}
            onReject={handleRejectSuggestion}
            onClose={() => setShowSuggestions(false)}
          />
        </SlidePanel>
        <SlidePanel open={showChat} width={280}>
          <ChatPanel
            messages={chatMessages}
            currentUserId={user?.id}
            onSend={handleSendChat}
            onClose={() => setShowChat(false)}
          />
        </SlidePanel>
        <SlidePanel open={showAssistant} width={340}>
          <AssistantPanel
            projectId={projectId}
            activePath={activePath}
            editorRef={editorRef}
            readOnly={isViewer}
            onClose={() => setShowAssistant(false)}
          />
        </SlidePanel>
      </div>
      <CommandPalette open={showPalette} onClose={() => setShowPalette(false)} commands={commands} />
    </div>
  );
}
