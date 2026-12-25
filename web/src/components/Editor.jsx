import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorView, keymap, lineNumbers, Decoration, gutter, GutterMarker, drawSelection } from '@codemirror/view';
import { EditorState, StateField, StateEffect, Compartment, Transaction, EditorSelection } from '@codemirror/state';
import { defaultKeymap } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting, foldGutter, foldKeymap, HighlightStyle } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { linter, lintGutter } from '@codemirror/lint';
import { oneDark } from '@codemirror/theme-one-dark';
import { tags as t } from '@lezer/highlight';
import { latex, latexCompletionSource, autocompletion, completionKeymap } from 'codemirror-lang-latex';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { vim, CodeMirror as VimCodeMirror } from '@replit/codemirror-vim';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { BASE_PATH } from '../basePath.js';
import { api, encodePath } from '../api.js';
import { syncFlashField, revealSyncTarget, latexHoverPreviews, editorExtrasTheme } from '../lib/editorExtras.js';

// @replit/codemirror-vim's normal-mode 'u' / Ctrl-r drive its own internal
// CodeMirror.commands.undo/redo, which by default call @codemirror/commands'
// history — a StateField this editor never installs, since undo here goes
// through Yjs's UndoManager instead (see yCollab below), which is the only
// thing that stays correct under concurrent remote edits. y-codemirror.next
// doesn't export its `undo`/`redo` StateCommand functions directly, but they
// are the `run` handlers already wired into yUndoManagerKeymap (the keymap
// this editor uses for Mod-z/Mod-y outside vim mode) — pulling them out of
// there and patching Vim's internal commands routes vim's keys through the
// same Yjs-aware commands. This is a one-time patch of the imported
// module's shared class, not per-editor-instance state, so it's done once
// here at import time.
const yUndoCommand = yUndoManagerKeymap.find((k) => k.key === 'Mod-z').run;
const yRedoCommand = yUndoManagerKeymap.find((k) => k.key === 'Mod-y').run;
VimCodeMirror.commands.undo = (cm) => {
  yUndoCommand(cm.cm6);
};
VimCodeMirror.commands.redo = (cm) => {
  yRedoCommand(cm.cm6);
};

// Mirrors server/src/lib/collab.js: the two "is it saved" messages and the
// reasons the server gives for closing a file.
const MESSAGE_SAVED = 4;
const MESSAGE_SAVE_FAILED = 5;
const CLOSE_REPLACED = 4000;
const CLOSE_ACCESS_CHANGED = 4001;
const CLOSE_ACCESS_REMOVED = 4003;
const CLOSE_FILE_GONE = 4004;
const CLOSE_NOT_TEXT = 4005;
const MARK_DELAY_MS = 150;
const MARK_RETRY_MS = 4000;

// \cite{...} and its many variants (\citep, \citet, \parencite, \autocite,
// \footcite, biblatex's capitalized forms, ...) — matched generically by
// "contains cite" rather than an exhaustive list of command names.
const CITE_COMMAND_RE = /\\\w*[Cc]ite\w*\*?(\[[^\]]*\])*\{[^}]*/;

function citationCompletionSource(getBibEntries) {
  return (context) => {
    const before = context.matchBefore(CITE_COMMAND_RE);
    if (!before) return null;
    const entries = getBibEntries();
    if (entries.length === 0) return null;

    const braceIdx = before.text.lastIndexOf('{');
    const argsText = before.text.slice(braceIdx + 1);
    const lastComma = argsText.lastIndexOf(',');
    const from = before.from + braceIdx + 1 + (lastComma + 1);

    return {
      from,
      options: entries.map((e) => ({ label: e.key, detail: e.title, type: 'constant' })),
      validFor: /^[^,}]*$/,
    };
  };
}

// \ref{, \eqref{, \autoref{, \cref{… offer every \label in the paper: the
// ones in this file as it stands right now, and the ones in the other files
// as the project page last collected them. Co-authors name labels in files
// you don't have open, and a mistyped one only shows up as "??" in the PDF.
const REF_COMMAND_RE = /\\(?:[a-zA-Z]*ref|labelcref)\*?\{[^}]*/;
const LABEL_RE = /\\label\{([^}]+)\}/g;

function refCompletionSource(getOtherLabels, filePath) {
  return (context) => {
    const before = context.matchBefore(REF_COMMAND_RE);
    if (!before) return null;
    const braceIdx = before.text.lastIndexOf('{');
    const argsText = before.text.slice(braceIdx + 1);
    const from = before.from + braceIdx + 1 + (argsText.lastIndexOf(',') + 1);

    const seen = new Set();
    const options = [];
    for (const match of context.state.doc.toString().matchAll(LABEL_RE)) {
      if (seen.has(match[1])) continue;
      seen.add(match[1]);
      options.push({ label: match[1], detail: 'this file', type: 'variable' });
    }
    for (const { label, file } of getOtherLabels()) {
      if (file === filePath || seen.has(label)) continue;
      seen.add(label);
      options.push({ label, detail: file, type: 'variable' });
    }
    if (options.length === 0) return null;
    return { from, options, validFor: /^[^,}]*$/ };
  };
}

// Image files carried by a paste or drop. A screenshot paste arrives as a
// single unnamed "image.png" item; drops carry real files.
function imageFilesFrom(transfer) {
  if (!transfer) return [];
  const files = [...(transfer.files ?? [])].filter((f) => f.type.startsWith('image/') || /\.pdf$/i.test(f.name));
  if (files.length > 0) return files;
  return [...(transfer.items ?? [])]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
}

function jumpToLine(view, line) {
  const doc = view.state.doc;
  const lineNum = Math.min(Math.max(line, 1), doc.lines);
  const pos = doc.line(lineNum).from;
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'center' }),
  });
  view.focus();
}

// Comment range highlighting — a StateField so ranges survive concurrent
// document edits via CodeMirror's own change-mapping (`Decoration.map`),
// same idea as the Yjs relative positions used to compute them in the
// first place. ProjectView recomputes absolute ranges from the threads'
// relative positions and pushes them in via setCommentRangesEffect.
const setCommentRangesEffect = StateEffect.define();

const commentHighlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    decorations = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setCommentRangesEffect)) {
        const marks = effect.value
          .filter((r) => r.from < r.to && r.to <= tr.state.doc.length)
          .sort((a, b) => a.from - b.from || a.to - b.to)
          .map((r) =>
            Decoration.mark({ class: r.resolved ? 'cm-comment-range-resolved' : 'cm-comment-range' }).range(
              r.from,
              r.to
            )
          );
        decorations = Decoration.set(marks, true);
      }
    }
    return decorations;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Suggestion range highlighting — same pattern as commentHighlightField
// above: a StateField so ranges survive concurrent document edits via
// CodeMirror's own change-mapping. ProjectView recomputes absolute ranges
// from each pending suggestion's Yjs relative-position anchor and pushes
// them in via setSuggestionRangesEffect. Pending inserts render with a
// green background (the text is already live in the doc); pending
// deletes render struck-through with a red tint (the text is still there
// on purpose, pending accept/reject).
const setSuggestionRangesEffect = StateEffect.define();

const suggestionHighlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    decorations = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setSuggestionRangesEffect)) {
        const marks = effect.value
          .filter((r) => r.from < r.to && r.to <= tr.state.doc.length)
          .sort((a, b) => a.from - b.from || a.to - b.to)
          .map((r) =>
            Decoration.mark({
              class: r.type === 'delete' ? 'cm-suggestion-delete' : 'cm-suggestion-insert',
            }).range(r.from, r.to)
          );
        decorations = Decoration.set(marks, true);
      }
    }
    return decorations;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Suggest-mode transaction rewriting — active only while the compartment
// below holds this extension (toggled via the setSuggestMode ref method,
// no remount needed, same idea as the spellcheck Compartment). Only user
// typing/deleting/pasting is rewritten; remote sync updates (pushed in by
// y-codemirror.next's ySync plugin via plain view.dispatch({changes})
// with no userEvent annotation) and undo/redo (no matching userEvent
// prefix either) fall through untouched by construction of the check
// below, not by special-casing their origin.
//
// The resulting suggestion metadata can't be reported synchronously from
// inside the filter: encoding a Yjs anchor needs the shared ytext to
// already contain the edit, and the filter runs *before* the transaction
// is applied to the view (and therefore before y-codemirror.next's ySync
// ViewPlugin has pushed the change into ytext, which happens during
// view.update(), after the filtered transaction exists). So the filter
// only queues {type, from, to} objects into pendingSuggestionsRef; the
// EditorView.updateListener below (which fires after every ViewPlugin,
// including ySync, has processed the update) drains the queue and calls
// onSuggestedChange with positions that are now valid against ytext.
function suggestModeFilter(pendingSuggestionsRef) {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    const userEvent = tr.annotation(Transaction.userEvent);
    const isDirectUserEdit =
      typeof userEvent === 'string' &&
      (userEvent.startsWith('input') || userEvent.startsWith('delete') || userEvent.startsWith('move'));
    if (!isDirectUserEdit) return tr;

    const chunks = [];
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      chunks.push({ fromA, toA, fromB, toB, text: inserted.toString() });
    });

    // Typing only adds text, so the edit goes through as it is and what it
    // added is marked.
    if (chunks.every((c) => c.fromA === c.toA)) {
      for (const c of chunks) {
        if (c.text.length > 0) pendingSuggestionsRef.current.push({ type: 'insert', from: c.fromB, to: c.toB });
      }
      return tr;
    }

    // Anything that removes text is rewritten: the old text stays (marked as
    // a suggested deletion) and the new text, if any, goes in right after it
    // (marked as a suggested insertion). Every range of the edit is handled,
    // so an edit made with several cursors, or a find-and-replace across the
    // file, can't slip through unmarked the way it used to.
    const changes = [];
    let shift = 0; // how much longer the document is by the time each range is reached
    let cursor = null;
    for (const { fromA, toA, text } of chunks) {
      if (toA > fromA) {
        pendingSuggestionsRef.current.push({ type: 'delete', from: fromA + shift, to: toA + shift });
        // After Backspace the cursor moves to the start of the marked range,
        // so the next one marks the character before it, not the same one.
        cursor ??= fromA + shift;
      }
      if (text.length > 0) {
        changes.push({ from: toA, insert: text });
        pendingSuggestionsRef.current.push({ type: 'insert', from: toA + shift, to: toA + shift + text.length });
        shift += text.length;
        cursor = toA + shift;
      }
    }
    return { changes, selection: EditorSelection.cursor(cursor ?? 0) };
  });
}

// Compile diagnostics — CodeMirror's @codemirror/lint package isn't an
// installed dependency here, so this is a small hand-rolled equivalent:
// a StateField holding the raw {line, severity, message} list (pushed in
// via ProjectView after each compile, mapped down to the current file),
// a derived Decoration field for the wavy underline, and a gutter that
// marks the same lines. Line numbers from the compile log can drift past
// the current doc (edits since the last compile) — clamped everywhere,
// and any further edit just clears the diagnostics outright rather than
// trying to remap stale positions.
const setDiagnosticsEffect = StateEffect.define();

const diagnosticsField = StateField.define({
  create() {
    return [];
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDiagnosticsEffect)) return effect.value;
    }
    if (tr.docChanged) return [];
    return value;
  },
});

function diagnosticsForLine(state, lineNumber) {
  const diagnostics = state.field(diagnosticsField, false) ?? [];
  const total = state.doc.lines;
  return diagnostics.filter((d) => Math.min(Math.max(d.line, 1), total) === lineNumber);
}

function computeDiagnosticDecorations(state) {
  const diagnostics = state.field(diagnosticsField, false) ?? [];
  const doc = state.doc;
  const marks = diagnostics
    .map((d) => {
      const lineNum = Math.min(Math.max(d.line, 1), doc.lines);
      const line = doc.line(lineNum);
      if (line.to <= line.from) return null;
      return Decoration.mark({
        class: d.severity === 'error' ? 'cm-diagnostic-error' : 'cm-diagnostic-warning',
        attributes: { title: d.message },
      }).range(line.from, line.to);
    })
    .filter(Boolean)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(marks, true);
}

const diagnosticDecorationField = StateField.define({
  create(state) {
    return computeDiagnosticDecorations(state);
  },
  update(decorations, tr) {
    const touched = tr.effects.some((e) => e.is(setDiagnosticsEffect));
    if (touched) return computeDiagnosticDecorations(tr.state);
    if (tr.docChanged) return Decoration.none;
    return decorations.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

class DiagnosticGutterMarker extends GutterMarker {
  constructor(severity, message) {
    super();
    this.severity = severity;
    this.message = message;
  }

  toDOM() {
    const span = document.createElement('span');
    span.textContent = this.severity === 'error' ? '●' : '▲';
    span.title = this.message;
    span.style.color = this.severity === 'error' ? '#d64545' : '#e0a030';
    span.style.fontSize = '10px';
    span.style.cursor = 'default';
    return span;
  }
}

const diagnosticGutter = gutter({
  class: 'cm-diagnostic-gutter',
  lineMarker(view, line) {
    const lineNumber = view.state.doc.lineAt(line.from).number;
    const matches = diagnosticsForLine(view.state, lineNumber);
    if (matches.length === 0) return null;
    const severity = matches.some((d) => d.severity === 'error') ? 'error' : 'warning';
    const message = matches.map((d) => d.message).join('; ');
    return new DiagnosticGutterMarker(severity, message);
  },
  lineMarkerChange(update) {
    return update.docChanged || update.transactions.some((tr) => tr.effects.some((e) => e.is(setDiagnosticsEffect)));
  },
});

// Browser-native spell check — CodeMirror's content DOM is contenteditable,
// so the browser's own spell checker (dictionary = the user's OS/browser
// language, not a bundled word list) already works if the contenteditable
// attributes ask for it. Off by default: it happily underlines LaTeX
// commands and math as "misspelled" too, which is noisy enough that it
// needs to be an opt-in toggle rather than always-on.
// Checks when typing pauses. Works on a copy of the text at that moment, and
// CodeMirror drops the answer if the document has moved on since.
function grammarExtension(projectId) {
  return [
    lintGutter(),
    linter(
      async (view) => {
        const text = view.state.doc.toString();
        if (!text.trim()) return [];
        let matches;
        try {
          ({ matches } = await api.checkGrammar(projectId, text));
        } catch {
          return [];
        }
        return matches
          .filter((m) => m.to <= view.state.doc.length)
          .map((m) => ({
            from: m.from,
            to: m.to,
            severity: m.kind === 'spelling' ? 'error' : 'warning',
            message: m.message,
            actions: m.replacements.map((replacement) => ({
              name: replacement,
              apply: (v, from, to) => v.dispatch({ changes: { from, to, insert: replacement } }),
            })),
          }));
      },
      { delay: 2500 },
    ),
  ];
}

function spellcheckAttrs(enabled) {
  return enabled
    ? { spellcheck: 'true', autocorrect: 'off', autocapitalize: 'off' }
    : { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' };
}

function insertAtCursor(view, text) {
  const { from, to } = view.state.selection.main;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
  });
  view.focus();
}

// Puts `before`/`after` around the selection. With nothing selected, the
// placeholder goes between them and is selected, so typing replaces it.
function wrapSelection(view, before, after, placeholder = '') {
  const { from, to } = view.state.selection.main;
  const inner = from === to ? placeholder : view.state.doc.sliceString(from, to);
  view.dispatch({
    changes: { from, to, insert: before + inner + after },
    selection: { anchor: from + before.length, head: from + before.length + inner.length },
  });
  view.focus();
}

// Inserts a block (a table, an equation) on lines of its own below the
// cursor's line, and selects `select` inside it if given, so the first thing
// to fill in is ready to type over.
function insertBlock(view, text, select) {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const atEmptyLine = line.length === 0;
  const pos = atEmptyLine ? line.from : line.to;
  const insert = atEmptyLine ? `${text}\n` : `\n${text}\n`;
  const start = pos + (atEmptyLine ? 0 : 1);
  const offset = select ? text.indexOf(select) : -1;
  view.dispatch({
    changes: { from: pos, insert },
    selection:
      offset >= 0
        ? { anchor: start + offset, head: start + offset + select.length }
        : { anchor: start + text.length },
    scrollIntoView: true,
  });
  view.focus();
}

// Adds \usepackage{name} to the preamble: after the last \usepackage there,
// else after \documentclass. Returns 'added', 'present' or 'no-preamble'.
export function addPackageToText(text, name, options = '') {
  const begin = text.indexOf('\\begin{document}');
  const preamble = begin === -1 ? text : text.slice(0, begin);
  if (!/\\documentclass/.test(preamble)) return { status: 'no-preamble' };
  const present = new RegExp(`\\\\(?:usepackage|RequirePackage)(?:\\[[^\\]]*\\])?\\{[^}]*\\b${name}\\b[^}]*\\}`);
  if (present.test(preamble)) return { status: 'present' };
  const line = `\\usepackage${options ? `[${options}]` : ''}{${name}}`;
  const lines = preamble.split('\n');
  let at = -1;
  lines.forEach((l, i) => {
    if (/^\s*\\usepackage/.test(l)) at = i;
  });
  if (at === -1) at = lines.findIndex((l) => /\\documentclass/.test(l));
  const pos = lines.slice(0, at + 1).join('\n').length;
  return { status: 'added', pos, insert: `\n${line}` };
}

// Neon theme — a cyberpunk-leaning look for the editor surface: near-black
// background, glowing cyan caret/selection, magenta keywords. Bundled the
// same way @codemirror/theme-one-dark bundles oneDark: an EditorView.theme
// for chrome (background, caret, gutters, ...) paired with a HighlightStyle
// for syntax colors, both applied together wherever `theme === 'neon'`.
const neonHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword], color: '#ff2bd6', fontWeight: 'bold' },
  { tag: [t.name, t.propertyName, t.tagName], color: '#39f0ff' },
  { tag: t.function(t.variableName), color: '#39f0ff' },
  { tag: [t.string, t.special(t.string)], color: '#39ff87' },
  { tag: t.comment, color: '#6f6f9c', fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null], color: '#ffb86c' },
  { tag: t.operator, color: '#e6faff' },
  { tag: [t.bracket, t.punctuation], color: '#9aa5d6' },
  { tag: t.heading, color: '#ff2bd6', fontWeight: 'bold' },
  { tag: t.invalid, color: '#ff5555' },
]);

const neonTheme = [
  EditorView.theme(
    {
      '&': { backgroundColor: '#05060c', color: '#e6faff' },
      '.cm-content': { caretColor: '#39f0ff' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#39f0ff', borderLeftWidth: '2px' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
        backgroundColor: 'rgba(57, 240, 255, 0.25)',
      },
      '.cm-activeLine': { backgroundColor: 'rgba(255, 43, 214, 0.06)' },
      '.cm-gutters': { backgroundColor: '#05060c', color: '#4d5786', border: 'none' },
      '.cm-activeLineGutter': { backgroundColor: 'rgba(255, 43, 214, 0.08)', color: '#39f0ff' },
      '.cm-foldPlaceholder': { backgroundColor: 'transparent', border: 'none', color: '#ff2bd6' },
      '.cm-matchingBracket, .cm-nonmatchingBracket': {
        backgroundColor: 'rgba(57, 240, 255, 0.2)',
        outline: 'none',
      },
    },
    { dark: true }
  ),
  syntaxHighlighting(neonHighlightStyle),
];

// Deterministic per-user color for remote cursors/selections — same user
// always renders the same color across sessions and browser tabs.
function userColor(userId) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return { color: `hsl(${hue}, 70%, 45%)`, colorLight: `hsl(${hue}, 70%, 45%, 0.25)` };
}

const Editor = forwardRef(function Editor(
  {
    projectId,
    filePath,
    collabGeneration,
    initialLine,
    theme,
    user,
    readOnly,
    spellcheck,
    grammar,
    vimMode,
    suggestMode,
    onChange,
    onJumpToPdf,
    onStatus,
    onRoomReset,
    onFileGone,
    carryOverRef,
    onAccessChanged,
    onAccessLost,
    onNotText,
    bibEntries,
    labels,
    onCollabHandles,
    onSelectionChange,
    onSuggestedChange,
    onImageFiles,
    getMacroSource,
  },
  ref
) {
  const containerRef = useRef(null);
  const viewRef = useRef(null);
  const spellcheckCompartmentRef = useRef(null);
  const grammarCompartmentRef = useRef(null);
  const suggestModeCompartmentRef = useRef(null);
  const pendingSuggestionsRef = useRef([]);
  const onChangeRef = useRef(onChange);
  const onJumpToPdfRef = useRef(onJumpToPdf);
  const onStatusRef = useRef(onStatus);
  const onRoomResetRef = useRef(onRoomReset);
  const bibEntriesRef = useRef(bibEntries ?? []);
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const onCollabHandlesRef = useRef(onCollabHandles);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onSuggestedChangeRef = useRef(onSuggestedChange);
  const onImageFilesRef = useRef(onImageFiles);
  const getMacroSourceRef = useRef(getMacroSource);
  onImageFilesRef.current = onImageFiles;
  getMacroSourceRef.current = getMacroSource;
  onChangeRef.current = onChange;
  onJumpToPdfRef.current = onJumpToPdf;
  onStatusRef.current = onStatus;
  onRoomResetRef.current = onRoomReset;
  const closeHandlersRef = useRef({});
  closeHandlersRef.current = { onFileGone, onAccessChanged, onAccessLost, onNotText };
  bibEntriesRef.current = bibEntries ?? [];
  onCollabHandlesRef.current = onCollabHandles;
  onSelectionChangeRef.current = onSelectionChange;
  onSuggestedChangeRef.current = onSuggestedChange;

  useImperativeHandle(ref, () => ({
    goToLine: (line) => {
      if (viewRef.current) jumpToLine(viewRef.current, line);
    },
    // SyncTeX landing: { line, word } selects the double-clicked word when it
    // is on (or near) that line and flashes the line either way.
    revealSource: (target) => {
      if (viewRef.current) revealSyncTarget(viewRef.current, target);
    },
    getCursorWord: () => {
      const view = viewRef.current;
      if (!view) return '';
      const { from, to, head } = view.state.selection.main;
      if (from !== to) return view.state.doc.sliceString(from, to);
      const word = view.state.wordAt(head);
      return word ? view.state.doc.sliceString(word.from, word.to) : '';
    },
    insertAtCursor: (text) => {
      if (viewRef.current) insertAtCursor(viewRef.current, text);
    },
    wrapSelection: (before, after, placeholder) => {
      if (viewRef.current) wrapSelection(viewRef.current, before, after, placeholder);
    },
    insertBlock: (text, select) => {
      if (viewRef.current) insertBlock(viewRef.current, text, select);
    },
    // Into this file's own preamble; the caller handles a file without one.
    addPackage: (name, options) => {
      const view = viewRef.current;
      if (!view) return 'no-preamble';
      const result = addPackageToText(view.state.doc.toString(), name, options);
      if (result.status === 'added') view.dispatch({ changes: { from: result.pos, insert: result.insert } });
      return result.status;
    },
    getSelectedText: () => {
      const view = viewRef.current;
      if (!view) return '';
      const { from, to } = view.state.selection.main;
      return from === to ? '' : view.state.doc.sliceString(from, to);
    },
    getCursorLine: () => {
      if (!viewRef.current) return 1;
      const state = viewRef.current.state;
      return state.doc.lineAt(state.selection.main.head).number;
    },
    selectRange: (from, to) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedFrom = Math.max(0, Math.min(from, view.state.doc.length));
      const clampedTo = Math.max(0, Math.min(to, view.state.doc.length));
      view.dispatch({
        selection: { anchor: clampedFrom, head: clampedTo },
        effects: EditorView.scrollIntoView(clampedFrom, { y: 'center' }),
      });
      view.focus();
    },
    setCommentRanges: (ranges) => {
      if (viewRef.current) {
        viewRef.current.dispatch({ effects: setCommentRangesEffect.of(ranges) });
      }
    },
    setSuggestionRanges: (ranges) => {
      if (viewRef.current) {
        viewRef.current.dispatch({ effects: setSuggestionRangesEffect.of(ranges) });
      }
    },
    setDiagnostics: (list) => {
      if (viewRef.current) {
        viewRef.current.dispatch({ effects: setDiagnosticsEffect.of(list ?? []) });
      }
    },
    // Reconfigures the transactionFilter compartment in place — same
    // no-remount approach as setSpellcheck. Off by default: an empty
    // extension array is a true no-op, so normal editing is unaffected
    // when suggest mode has never been turned on.
    setSuggestMode: (enabled) => {
      const view = viewRef.current;
      const compartment = suggestModeCompartmentRef.current;
      if (view && compartment) {
        view.dispatch({
          effects: compartment.reconfigure(enabled ? suggestModeFilter(pendingSuggestionsRef) : []),
        });
      }
    },
    // Used by accept/reject to apply (or undo) a suggestion's doc edit.
    // Dispatched with no userEvent annotation, so even while suggest mode
    // is on, the transactionFilter above leaves it alone — this is the
    // resolution of a suggestion, not a new one.
    replaceRange: (from, to, text) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedFrom = Math.max(0, Math.min(from, view.state.doc.length));
      const clampedTo = Math.max(0, Math.min(to, view.state.doc.length));
      view.dispatch({ changes: { from: clampedFrom, to: clampedTo, insert: text ?? '' } });
    },
    // Reconfigures spellcheck in place via a Compartment rather than
    // remounting the whole editor (unlike vimMode, which does remount) —
    // toggling it shouldn't tear down and resync the Yjs doc/provider.
    setSpellcheck: (enabled) => {
      const view = viewRef.current;
      const compartment = spellcheckCompartmentRef.current;
      if (view && compartment) {
        view.dispatch({
          effects: compartment.reconfigure(EditorView.contentAttributes.of(spellcheckAttrs(enabled))),
        });
      }
    },
    setGrammar: (enabled) => {
      const view = viewRef.current;
      const compartment = grammarCompartmentRef.current;
      if (view && compartment) {
        view.dispatch({ effects: compartment.reconfigure(enabled ? grammarExtension(projectId) : []) });
      }
    },
    getText: () => viewRef.current?.state.doc.toString() ?? '',
    focus: () => viewRef.current?.focus(),
  }));

  useEffect(() => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');

    const indexeddb = new IndexeddbPersistence(
      `quireloop:${projectId}:${filePath}:${collabGeneration ?? 0}`,
      ydoc
    );

    // Unsaved typing brought over from this file's previous name.
    const carried = carryOverRef?.current;
    if (carried?.path === filePath) {
      carryOverRef.current = null;
      Y.applyUpdate(ydoc, carried.update);
    }

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const provider = new WebsocketProvider(
      `${wsProtocol}//${window.location.host}${BASE_PATH}/ws/${projectId}`,
      // The room name becomes part of the address as it is.
      encodePath(filePath),
      ydoc
    );

    if (user) {
      const { color, colorLight } = userColor(user.id);
      // The server replaces the name with the signed-in account, so what
      // others see can't be changed from here.
      provider.awareness.setLocalStateField('user', { name: user.email, id: user.id, color, colorLight });
    }

    // What the toolbar says about this file. "Saved" has to mean the server
    // wrote it to disk, so every local change is numbered, the number is sent
    // after the change, and the server answers with the highest number that
    // is on disk (MESSAGE_SAVED in server/src/lib/collab.js). Until this, the
    // label said "Saved" as soon as the connection opened and kept saying it
    // whatever happened afterwards.
    let localSeq = 0;
    let savedSeq = 0;
    let connected = false;
    let synced = false;
    let saveError = null;
    let ended = false; // closed for a reason that reconnecting can't fix
    let markTimer = null;
    let lastStatus = null;

    const report = () => {
      let state;
      if (ended) state = 'ended';
      else if (!connected) state = localSeq > savedSeq ? 'offline-unsent' : 'offline';
      else if (!synced) state = 'syncing';
      else if (saveError) state = 'save-failed';
      else state = localSeq > savedSeq ? 'saving' : 'saved';
      const key = `${state}:${saveError ?? ''}`;
      if (key === lastStatus) return;
      lastStatus = key;
      onStatusRef.current?.(state, saveError);
    };

    const sendMark = () => {
      markTimer = null;
      if (!connected || !synced || provider.ws?.readyState !== 1) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SAVED);
      encoding.writeVarUint(encoder, localSeq);
      provider.ws.send(encoding.toUint8Array(encoder));
    };
    const scheduleMark = () => {
      markTimer ??= setTimeout(sendMark, MARK_DELAY_MS);
    };
    // A mark that got lost with a dropped connection is simply sent again.
    const markRetry = setInterval(() => {
      if (localSeq > savedSeq) scheduleMark();
    }, MARK_RETRY_MS);

    const onLocalUpdate = (_update, origin) => {
      // Changes that arrive from the server are already there.
      if (origin === provider) return;
      localSeq += 1;
      scheduleMark();
      report();
    };
    ydoc.on('update', onLocalUpdate);

    provider.messageHandlers[MESSAGE_SAVED] = (_encoder, decoder) => {
      savedSeq = Math.max(savedSeq, decoding.readVarUint(decoder));
      saveError = null;
      report();
    };
    provider.messageHandlers[MESSAGE_SAVE_FAILED] = (_encoder, decoder) => {
      saveError = decoding.readVarString(decoder);
      report();
    };

    // Typing is held back until there is something to type into: this
    // browser's own copy of the file, or the server's. An empty editor that
    // accepted text before either arrived merged that text into the wrong
    // place once the real file loaded.
    const loadGate = new Compartment();
    const locked = [EditorState.readOnly.of(true), EditorView.editable.of(false)];
    let loaded = false;
    const markLoaded = () => {
      if (loaded) return;
      loaded = true;
      viewRef.current?.dispatch({ effects: loadGate.reconfigure([]) });
    };
    indexeddb.whenSynced.then(() => {
      if (ytext.length > 0) markLoaded();
    });

    provider.on('connection-close', (event) => {
      const handlers = closeHandlersRef.current;
      const stop = () => {
        ended = true;
        provider.disconnect();
        report();
      };
      if (event?.code === CLOSE_REPLACED) {
        // The server replaced this file's history, so this doc's saved state
        // must not rejoin it: merged, the whole text would be there twice.
        // The local copy is dropped and the editor starts again from the
        // server's. Anything typed here and never sent goes with it, so it is
        // handed over for the person to keep.
        stop();
        const unsent = localSeq > savedSeq ? ytext.toString() : null;
        indexeddb
          .clearData()
          .catch(() => {})
          .then(() => onRoomResetRef.current?.(unsent));
      } else if (event?.code === CLOSE_ACCESS_CHANGED) {
        stop();
        handlers.onAccessChanged?.();
      } else if (event?.code === CLOSE_ACCESS_REMOVED) {
        stop();
        handlers.onAccessLost?.();
      } else if (event?.code === CLOSE_FILE_GONE) {
        stop();
        // A renamed file is the same document under its new name, so what
        // was typed here and not yet saved can follow it there and merge in.
        const movedTo = event.reason?.startsWith('moved ') ? event.reason.slice(6) : null;
        const unsent = movedTo && localSeq > savedSeq ? Y.encodeStateAsUpdate(ydoc) : null;
        indexeddb.clearData().catch(() => {});
        handlers.onFileGone?.(movedTo, unsent);
      } else if (event?.code === CLOSE_NOT_TEXT) {
        stop();
        handlers.onNotText?.();
      }
    });
    provider.on('status', ({ status }) => {
      connected = status === 'connected';
      if (!connected) synced = false;
      report();
    });
    provider.on('sync', (isSynced) => {
      synced = isSynced;
      if (isSynced) {
        markLoaded();
        // Whatever this browser held from working offline has just been sent,
        // so ask whether the server has it on disk before saying "Saved".
        localSeq += 1;
        scheduleMark();
      }
      report();
    });
    report();

    const reportChange = () => onChangeRef.current?.(ytext.toString());
    ytext.observe(reportChange);

    spellcheckCompartmentRef.current = new Compartment();
    grammarCompartmentRef.current = new Compartment();
    suggestModeCompartmentRef.current = new Compartment();
    pendingSuggestionsRef.current = [];

    const state = EditorState.create({
      doc: ytext.toString(),
      extensions: [
        // vim() must come first in the extensions array so it can intercept
        // keys before other keymaps see them (per the package's own README).
        // drawSelection() is also needed alongside it — without it, visual
        // mode's block/line selections render with the browser's native
        // (non-block-aware) selection instead of vim's expected highlight.
        ...(vimMode ? [vim(), drawSelection()] : []),
        lineNumbers(),
        foldGutter(),
        EditorView.lineWrapping,
        yCollab(ytext, provider.awareness),
        loadGate.of(locked),
        spellcheckCompartmentRef.current.of(EditorView.contentAttributes.of(spellcheckAttrs(spellcheck))),
        grammarCompartmentRef.current.of(grammar ? grammarExtension(projectId) : []),
        suggestModeCompartmentRef.current.of(suggestMode ? suggestModeFilter(pendingSuggestionsRef) : []),
        // enableAutocomplete disabled here so we can fold in our own
        // \cite{} source alongside the built-in command/environment
        // completions — codemirror-lang-latex's own autocomplete uses
        // `override`, which replaces rather than merges completion
        // sources, so both need to live in one autocompletion() call.
        latex({ enableAutocomplete: false }),
        autocompletion({
          override: [
            latexCompletionSource(true),
            citationCompletionSource(() => bibEntriesRef.current),
            refCompletionSource(() => labelsRef.current ?? [], filePath),
          ],
        }),
        keymap.of(completionKeymap),
        search(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        ...(theme === 'dark' ? [oneDark] : theme === 'neon' ? neonTheme : []),
        EditorView.domEventHandlers({
          dblclick(event, view) {
            // Leaves the browser's own double-click word-selection alone —
            // this just additionally jumps the PDF preview to the matching
            // spot, double-click to locate. By now
            // CodeMirror has already selected the word under the pointer
            // (on the second mousedown), so it rides along: the viewer uses
            // it to pick the exact word out of the line's boxes.
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return;
            const line = view.state.doc.lineAt(pos).number;
            const { from, to } = view.state.selection.main;
            const word = to > from && to - from < 80 ? view.state.doc.sliceString(from, to) : '';
            onJumpToPdfRef.current?.(line, word);
          },
          // Pasting a screenshot or dropping image files uploads them into
          // figures/ and inserts a figure block, like LaTeX
          // Workshop. Plain-text pastes and drops fall through untouched.
          paste(event, view) {
            const files = imageFilesFrom(event.clipboardData);
            if (files.length === 0 || !onImageFilesRef.current || readOnly) return false;
            event.preventDefault();
            onImageFilesRef.current(files, view.state.selection.main.head);
            return true;
          },
          drop(event, view) {
            const files = imageFilesFrom(event.dataTransfer);
            if (files.length === 0 || !onImageFilesRef.current || readOnly) return false;
            event.preventDefault();
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
            onImageFilesRef.current(files, pos);
            return true;
          },
        }),
        keymap.of([
          // the usual binding for "SyncTeX from cursor". (Compile
          // shortcuts live in ProjectView, so they work outside the editor.)
          {
            key: 'Ctrl-Alt-j',
            preventDefault: true,
            run: (view) => {
              const { head, from, to } = view.state.selection.main;
              const word = to > from ? view.state.doc.sliceString(from, to) : view.state.wordAt(head);
              const text = typeof word === 'string' ? word : word ? view.state.doc.sliceString(word.from, word.to) : '';
              onJumpToPdfRef.current?.(view.state.doc.lineAt(head).number, text);
              return true;
            },
          },
          ...foldKeymap,
        ]),
        keymap.of([...yUndoManagerKeymap, ...defaultKeymap, ...searchKeymap]),
        syncFlashField,
        latexHoverPreviews({
          getBibEntries: () => bibEntriesRef.current,
          getMacros: () => getMacroSourceRef.current?.() ?? {},
        }),
        editorExtrasTheme,
        commentHighlightField,
        suggestionHighlightField,
        diagnosticsField,
        diagnosticDecorationField,
        diagnosticGutter,
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            const { from, to } = update.state.selection.main;
            onSelectionChangeRef.current?.(from !== to);
          }
          // Drain suggestion metadata queued by suggestModeFilter during
          // this same dispatch — see the long comment on suggestModeFilter
          // for why this has to happen post-update rather than inside the
          // filter itself (ySync has pushed the edit into ytext by now).
          if (pendingSuggestionsRef.current.length > 0) {
            const queued = pendingSuggestionsRef.current;
            pendingSuggestionsRef.current = [];
            for (const change of queued) onSuggestedChangeRef.current?.(change);
          }
        }),
        EditorView.theme({
          // Set by the zoom buttons on the editor's wrapper, without a remount.
          '&': { height: '100%', fontSize: 'var(--editor-font-size, 14px)' },
          '.cm-scroller': {
            overflow: 'auto',
            fontFamily: "'JetBrains Mono Variable', ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
          },
          '.cm-comment-range': { backgroundColor: 'rgba(255, 205, 60, 0.35)' },
          '.cm-comment-range-resolved': { backgroundColor: 'rgba(150, 150, 150, 0.2)' },
          '.cm-suggestion-insert': { backgroundColor: 'rgba(60, 200, 90, 0.25)' },
          '.cm-suggestion-delete': {
            backgroundColor: 'rgba(220, 70, 70, 0.2)',
            textDecoration: 'line-through',
          },
          '.cm-diagnostic-error': {
            textDecoration: 'underline wavy #d64545',
            textDecorationSkipInk: 'none',
          },
          '.cm-diagnostic-warning': {
            textDecoration: 'underline wavy #e0a030',
            textDecorationSkipInk: 'none',
          },
          '.cm-diagnostic-gutter': { width: '14px' },
        }),
        // Belt-and-suspenders with the websocket-layer drop of viewer
        // updates: this keeps a viewer from even trying to type locally.
        ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
      ],
    });

    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;
    if (loaded) view.dispatch({ effects: loadGate.reconfigure([]) });

    // Leaving with changes the server hasn't confirmed gets the browser's own
    // "leave this page?" question.
    const onBeforeUnload = (event) => {
      if (localSeq > savedSeq && !readOnly && !ended) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    // A jump into a file that isn't open yet (PDF double-click, search hit)
    // mounts this editor with an initial target. The document is usually
    // still empty at this point — its text arrives from IndexedDB or the
    // server a moment later — so jumping now clamped every target to line
    // 1. Wait until the target line exists, or the first sync completes.
    let pendingTarget = initialLine ?? null;
    const targetLine = (t) => (typeof t === 'number' ? t : t?.line ?? 1);
    const tryPendingJump = (synced = false) => {
      if (!pendingTarget || !viewRef.current) return;
      if (!synced && view.state.doc.lines < targetLine(pendingTarget)) return;
      const target = pendingTarget;
      pendingTarget = null;
      // After the current update: yCollab applies the text to the view in
      // its own observer of this same change.
      setTimeout(() => {
        if (view.dom.isConnected) revealSyncTarget(view, target);
      }, 0);
    };
    tryPendingJump();
    const onTextForJump = () => tryPendingJump();
    const onSyncForJump = (synced) => synced && tryPendingJump(true);
    ytext.observe(onTextForJump);
    provider.on('sync', onSyncForJump);

    onCollabHandlesRef.current?.({ ydoc, ytext, view });

    return () => {
      onCollabHandlesRef.current?.(null);
      window.removeEventListener('beforeunload', onBeforeUnload);
      clearInterval(markRetry);
      clearTimeout(markTimer);
      ydoc.off('update', onLocalUpdate);
      ytext.unobserve(reportChange);
      ytext.unobserve(onTextForJump);
      provider.off('sync', onSyncForJump);
      view.destroy();
      provider.destroy();
      indexeddb.destroy();
      ydoc.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, filePath, collabGeneration, theme, readOnly, vimMode]);

  return <div ref={containerRef} style={{ height: '100%' }} />;
});

export default Editor;
