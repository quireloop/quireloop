import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { useEffect, useRef, useState } from 'react';
import { buildTree } from '../lib/fileTree.js';

// "a/b/c.tex" -> ["a", "a/b"]
function foldersAbove(filePath) {
  const parts = (filePath ?? '').split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

// Who else has a file open, as initials beside its name.
function Presence({ people }) {
  if (!people?.length) return null;
  const label = `Open now: ${people.map((p) => p.email).join(', ')}`;
  return (
    <span className="tree-presence" title={label} aria-label={label}>
      {people.slice(0, 3).map((p) => (
        <i key={p.userId}>{p.email.slice(0, 1).toUpperCase()}</i>
      ))}
      {people.length > 3 && <i>+{people.length - 3}</i>}
    </span>
  );
}

function FolderNode({ node, collapsed, onToggle, depth, ...rest }) {
  const { readOnly, selected, onToggleSelect, onRename, presence, currentUserId } = rest;
  const isCollapsed = collapsed.has(node.path);
  // A closed folder still says somebody is working inside it.
  const inside = new Map();
  if (isCollapsed) {
    for (const [filePath, people] of Object.entries(presence ?? {})) {
      if (!filePath.startsWith(`${node.path}/`)) continue;
      for (const person of people) if (person.userId !== currentUserId) inside.set(person.userId, person);
    }
  }

  async function handleRename(e) {
    e.stopPropagation();
    const name = await promptDialog({ title: 'Rename or move folder', defaultValue: node.path, confirmLabel: 'Rename' });
    if (name && name !== node.path) onRename(node.path, name.replace(/\/+$/, ''));
  }

  return (
    <div role="group" aria-label={node.name}>
      <div className="tree-row folder" style={{ paddingLeft: 8 + depth * 14 }}>
        {!readOnly && (
          <input
            type="checkbox"
            checked={selected.has(node.path)}
            onChange={() => onToggleSelect(node.path)}
            aria-label={`Select folder ${node.path}`}
          />
        )}
        <button className="tree-name" onClick={() => onToggle(node.path)} aria-expanded={!isCollapsed}>
          <span aria-hidden="true" className={`tree-caret${isCollapsed ? '' : ' open'}`}>▶</span>
          <span>{node.name}/</span>
        </button>
        <Presence people={[...inside.values()]} />
        {!readOnly && (
          <button className="tree-action" onClick={handleRename} title="Rename or move" aria-label={`Rename folder ${node.path}`}>
            ✎
          </button>
        )}
      </div>
      {!isCollapsed &&
        node.children.map((child) =>
          child.type === 'folder' ? (
            <FolderNode key={child.path} node={child} collapsed={collapsed} onToggle={onToggle} depth={depth + 1} {...rest} />
          ) : (
            <FileRow key={child.path} file={child} depth={depth + 1} {...rest} />
          )
        )}
    </div>
  );
}

function FileRow({ file, activePath, depth, readOnly, selected, presence, currentUserId, onToggleSelect, onSelect, onRename, onDelete }) {
  async function handleRename(e) {
    e.stopPropagation();
    const name = await promptDialog({
      title: 'Rename or move file',
      message: 'Include a folder, like sections/intro.tex, to move it.',
      defaultValue: file.path,
      confirmLabel: 'Rename',
    });
    if (name && name !== file.path) onRename(file.path, name);
  }

  async function handleDelete(e) {
    e.stopPropagation();
    const confirmed = await confirmDialog({
      title: `Delete ${file.path}?`,
      message: 'Anyone who has it open will see it close. An earlier version can bring it back.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (confirmed) onDelete(file.path);
  }

  const others = (presence?.[file.path] ?? []).filter((p) => p.userId !== currentUserId);
  const active = file.path === activePath;

  return (
    <div className={`tree-row${active ? ' active' : ''}`} style={{ paddingLeft: 8 + depth * 14 }}>
      {!readOnly && (
        <input
          type="checkbox"
          checked={selected.has(file.path)}
          onChange={() => onToggleSelect(file.path)}
          aria-label={`Select ${file.path}`}
        />
      )}
      <button className="tree-name" onClick={() => onSelect(file)} aria-current={active ? 'true' : undefined} title={file.path}>
        <span>{file.name}</span>
      </button>
      <Presence people={others} />
      {!readOnly && (
        <>
          <button className="tree-action" onClick={handleRename} title="Rename or move" aria-label={`Rename ${file.path}`}>
            ✎
          </button>
          <button className="tree-action danger" onClick={handleDelete} title="Delete" aria-label={`Delete ${file.path}`}>
            ×
          </button>
        </>
      )}
    </div>
  );
}

export default function FileTree({
  files,
  activePath,
  readOnly,
  presence,
  currentUserId,
  onSelect,
  onUpload,
  onCreate,
  onCreateFolder,
  onRename,
  onDelete,
  onDeleteMany,
}) {
  const fileInputRef = useRef(null);
  // Folders start closed, so a project with many folders opens to a short
  // list; the folders around the open file are opened for it.
  const [expanded, setExpanded] = useState(() => new Set(foldersAbove(activePath)));
  const [dragOver, setDragOver] = useState(false);
  const [selected, setSelected] = useState(new Set());

  const tree = buildTree(files);
  const collapsed = { has: (path) => !expanded.has(path) };

  useEffect(() => {
    const above = foldersAbove(activePath);
    if (above.length) setExpanded((prev) => new Set([...prev, ...above]));
  }, [activePath]);

  function toggleFolder(path) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleSelect(path) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  // Figures go to figures/, as they always have. Everything else (a .bib, a
  // class file, a chapter) goes where LaTeX will look for it: the top of the
  // project, or the one folder that is ticked.
  function uploadFolder(file) {
    const ticked = [...selected].filter((p) => files.some((f) => f.type === 'folder' ? f.path === p : f.path.startsWith(`${p}/`)));
    if (ticked.length === 1) return ticked[0];
    return /\.(png|jpe?g|gif|pdf|eps|svg|webp)$/i.test(file.name) ? 'figures' : '';
  }

  async function handleFileChosen(e) {
    const chosen = Array.from(e.target.files ?? []);
    e.target.value = '';
    for (const file of chosen) await onUpload(file, uploadFolder(file));
  }

  async function handleCreate() {
    const name = await promptDialog({
      title: 'New file',
      message: 'Include a folder, like sections/intro.tex, to put it in one.',
      placeholder: 'section2.tex',
      confirmLabel: 'Create',
    });
    if (name) onCreate(name);
  }

  async function handleCreateFolder() {
    const name = await promptDialog({ title: 'New folder', placeholder: 'figures', confirmLabel: 'Create' });
    if (name) onCreateFolder(name);
  }

  async function handleDrop(e) {
    e.preventDefault();
    setDragOver(false);
    if (readOnly) return;
    const dropped = Array.from(e.dataTransfer.files ?? []);
    for (const file of dropped) await onUpload(file, uploadFolder(file));
  }

  async function handleDeleteSelected() {
    const paths = [...selected];
    if (paths.length === 0) return;
    const confirmed = await confirmDialog({
      title: `Delete ${paths.length} item${paths.length > 1 ? 's' : ''}?`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    await onDeleteMany(paths);
    setSelected(new Set());
  }

  return (
    <div
      onDragOver={(e) => {
        if (readOnly) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className="file-tree"
      style={{
        padding: 8,
        overflowY: 'auto',
        height: '100%',
        background: dragOver ? 'var(--accent-bg)' : 'transparent',
      }}
    >
      {selected.size > 0 && !readOnly ? (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '4px 8px', gap: 4 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{selected.size} selected</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button onClick={handleDeleteSelected} style={{ fontSize: 12, padding: '2px 8px', color: 'var(--danger)' }}>
              Delete
            </button>
            <button onClick={() => setSelected(new Set())} style={{ fontSize: 12, padding: '2px 8px' }}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', margin: '0 0 6px', gap: 4 }}>
          {!readOnly && (
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              <button onClick={handleCreate} style={{ fontSize: 12, padding: '3px 8px', whiteSpace: 'nowrap' }}>
                New file
              </button>
              <button onClick={handleCreateFolder} style={{ fontSize: 12, padding: '3px 8px', whiteSpace: 'nowrap' }}>
                Folder
              </button>
              <button onClick={() => fileInputRef.current.click()} style={{ fontSize: 12, padding: '3px 8px' }}>
                Upload
              </button>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileChosen}
            style={{ display: 'none' }}
          />
        </div>
      )}
      {tree.length === 0 && (
        <p className="tree-empty">{readOnly ? 'This project has no files yet.' : 'No files yet. Make one, or drop files here.'}</p>
      )}
      {tree.map((node) => {
        const shared = {
          activePath,
          readOnly,
          selected,
          presence,
          currentUserId,
          onToggleSelect: toggleSelect,
          onSelect,
          onRename,
          onDelete,
        };
        return node.type === 'folder' ? (
          <FolderNode key={node.path} node={node} collapsed={collapsed} onToggle={toggleFolder} depth={0} {...shared} />
        ) : (
          <FileRow key={node.path} file={node} depth={0} {...shared} />
        );
      })}
    </div>
  );
}
