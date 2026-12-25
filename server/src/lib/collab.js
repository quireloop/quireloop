import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync.js';
import * as awarenessProtocol from 'y-protocols/awareness.js';
import * as encoding from 'lib0/encoding.js';
import * as decoding from 'lib0/decoding.js';
import { projectDir, resolveUserPath } from './storage.js';
import { readManifest, updateManifest } from './manifest.js';
import { findUserById } from './auth.js';
import { deviceExists } from './devices.js';
import { resolveRole } from './authMiddleware.js';

// Hand-rolled y-websocket wire protocol — y-websocket v3 ships no
// server-side utilities, only the browser client, so the sync/awareness
// message framing below mirrors the (unpublished-as-a-package) reference
// server implementation: message type 0 = sync step / update, 1 = awareness.
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
// Quireloop's own additions; 2 and 3 are taken by y-websocket (auth, query
// awareness). A browser sends "everything up to my edit number N has left this
// tab" and is told back once that is on disk, which is what lets it say
// "Saved" and mean it. Clients that never send one are never sent one, so an
// older tab or a laptop's live link sees no message it doesn't know.
const MESSAGE_SAVED = 4;
const MESSAGE_SAVE_FAILED = 5;

// Why a connection was closed, for the browser to act on. Plain numbers in the
// range websockets leave to applications.
export const CLOSE = {
  REPLACED: 4000, // the file's history was replaced (restore, unrelated copy)
  ACCESS_CHANGED: 4001, // same person, different role: reconnect to pick it up
  ACCESS_REMOVED: 4003, // no longer allowed in this project at all
  FILE_GONE: 4004, // renamed or deleted
  NOT_TEXT: 4005, // not something that can be edited as text
};

const PERSIST_DEBOUNCE_MS = 2000;
const SAVE_RETRY_MS = 5000;
// How often a file someone has open is checked for changes made outside
// Quireloop: another editor, a script, an assistant writing the file.
const DISK_CHECK_MS = 1500;
const RECENT_EDITORS_TTL_MS = 10 * 60 * 1000;
// A room nobody is connected to is saved and dropped after this long. Without
// it every file ever opened stayed in memory until the server restarted.
const ROOM_IDLE_MS = 30 * 1000;
// Connections whose access may have changed without anyone telling this module
// (an expired invite, an edited manifest) are found by this sweep. Changes made
// through the API are applied at once by the routes that make them.
const ACCESS_SWEEP_MS = 30 * 1000;
// A browser that vanished without closing (laptop lid, dropped wifi) is noticed
// by a ping it doesn't answer, rather than hours later by TCP.
const HEARTBEAT_MS = 30 * 1000;
export const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_AWARENESS_STATE_BYTES = 16 * 1024;

// One Y.Doc per (ownerId, projectId, filePath) — the "room" that every
// browser tab editing that file connects into. Content is debounce-
// persisted to the real file on disk so compile/git/download keep working
// exactly as before, just fed by whichever content is most current.
const rooms = new Map();

// Held while something replaces a project's files wholesale (a version
// restore, a git pull). New rooms wait for it and saves pause, so neither can
// read or write a half-replaced project.
const projectLocks = new Map();

// 'join' and 'leave' fire for each editor connection, so a laptop's copy can
// open and close its live link to the server (lib/syncClient.js).
export const roomEvents = new EventEmitter();

let log = { warn() {}, error() {} };
export function setLogger(logger) {
  log = logger;
}

function projectKey(ownerId, projectId) {
  return `${ownerId}\u0000${projectId}`;
}

function roomKey(ownerId, projectId, filePath) {
  return `${projectKey(ownerId, projectId)}\u0000${filePath}`;
}

function roomsOf(ownerId, projectId) {
  const prefix = `${projectKey(ownerId, projectId)}\u0000`;
  return [...rooms].filter(([key]) => key.startsWith(prefix));
}

export function isText(buffer) {
  if (buffer.length > MAX_TEXT_BYTES || buffer.includes(0)) return false;
  return Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer);
}

// Says whether a path can be opened as a room at all. An image opened as text
// came back from its first save as garbage, and a room for a file that isn't
// there would create it: that is how a renamed or deleted file used to return.
export async function describeFile(ownerId, projectId, filePath) {
  let target;
  try {
    target = await resolveUserPath(ownerId, projectId, filePath);
  } catch {
    return 'missing';
  }
  const stat = await fs.stat(target).catch(() => null);
  if (!stat?.isFile()) return 'missing';
  if (stat.size > MAX_TEXT_BYTES) return 'not-text';
  const buffer = await fs.readFile(target).catch(() => null);
  if (!buffer) return 'missing';
  return isText(buffer) ? 'text' : 'not-text';
}

// null when the file is not there. Anything else that goes wrong (the disk, a
// permission) is thrown, because "missing" makes a room give the file up.
async function statFile(room) {
  try {
    const stat = await fs.stat(await resolveUserPath(room.ownerId, room.projectId, room.filePath));
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

async function readText(room) {
  try {
    return await fs.readFile(await resolveUserPath(room.ownerId, room.projectId, room.filePath), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

// Replaces a file in one step where that changes nothing else about it, so a
// crash or a full disk can't leave half a paper behind. A file that belongs to
// someone else (a member's own folder, opened in place) or has other names is
// written in place instead: a replacement would be a new file, owned by the
// server's account and cut off from its other names.
async function writeFileSafely(target, data) {
  const stat = await fs.stat(target).catch(() => null);
  const ours = stat && (typeof process.getuid !== 'function' || stat.uid === process.getuid());
  if (!stat || !ours || stat.nlink > 1 || process.platform === 'win32') {
    await fs.writeFile(target, data);
    return;
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await fs.open(tmp, 'w', stat.mode & 0o777);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// Records that the file on disk holds `text`, and that `state` is the one that
// text came from: the common ancestor for the next merge. The two must be taken
// at the same moment. A state read after the file was written also held what was
// typed during the write, and the next outside edit, compared against it, looked
// like someone had deleted that typing.
function markInSync(room, text, stat, state) {
  room.disk = { text, mtimeMs: stat?.mtimeMs ?? null, size: stat?.size ?? null };
  room.baseState = state;
}

// Brings in a change made to the file outside Quireloop. A room stays loaded
// after its editors leave, and without this its text, older than the file,
// was written straight back over the outside edit on the next save.
//
// The outside text is applied to a copy of the doc as it was when it last
// matched the file, then merged in, so edits typed in the browser since then
// are kept alongside it rather than either one replacing the other.
//
// Returns 'missing' when the file is gone.
async function checkDisk(room, { settled = false } = {}) {
  if (!room.disk) return undefined;
  const stat = await statFile(room);
  if (!stat) return 'missing';
  room.missingSince = null;
  if (stat.mtimeMs === room.disk.mtimeMs && stat.size === room.disk.size) return undefined;
  // While polling, wait until the file stops changing, so a write still in
  // progress isn't read halfway through.
  if (settled) {
    const last = room.pendingStat;
    room.pendingStat = stat;
    if (!last || last.mtimeMs !== stat.mtimeMs || last.size !== stat.size) return undefined;
  }
  room.pendingStat = null;
  const text = await readText(room);
  if (text === null) return 'missing';
  if (text === room.disk.text) {
    room.disk = { ...room.disk, ...stat };
    return undefined;
  }
  const fork = new Y.Doc();
  Y.applyUpdate(fork, room.baseState);
  applyTextDiff(fork, text);
  const outside = Y.encodeStateAsUpdate(fork, Y.encodeStateVector(room.doc));
  // The fork now matches the file, so it is the ancestor for the next merge.
  room.disk = { text, ...stat };
  room.baseState = Y.encodeStateAsUpdate(fork);
  fork.destroy();
  Y.applyUpdate(room.doc, outside, 'disk');
  return undefined;
}

// A file that is gone was renamed or deleted by something other than
// Quireloop's own routes, which close the room themselves. Programs that save
// by deleting and rewriting leave a gap, so the room is only given up once the
// file has stayed away; until then nothing is written, because writing is what
// used to bring deleted files back.
function fileMissing(room) {
  room.missingSince ??= Date.now();
  if (Date.now() - room.missingSince >= DISK_CHECK_MS || room.conns.size === 0) {
    closeRoom(room, CLOSE.FILE_GONE, 'file gone');
  }
}

// Disk checks and saves for one room run one at a time, so a check can't read
// the file while a save is writing it, or merge the same change twice.
function serialize(room, fn) {
  const run = room.diskQueue.then(fn, fn);
  room.diskQueue = run.catch(() => {});
  return run;
}

// The Y.Doc binary is persisted alongside the plain-text file so a room
// keeps its CRDT identity across server restarts. Without this, every
// restart re-seeded a fresh doc from the .tex file with brand-new item
// ids — and any client still holding IndexedDB state from before the
// restart would merge the two docs into duplicated content.
function ydocDir(ownerId, projectId) {
  return path.join(projectDir(ownerId, projectId), '.quireloop-ydoc');
}

function ydocStatePath(ownerId, projectId, filePath) {
  return path.join(ydocDir(ownerId, projectId), `${encodeURIComponent(filePath)}.bin`);
}

async function loadYdocState(ownerId, projectId, filePath) {
  try {
    return await fs.readFile(ydocStatePath(ownerId, projectId, filePath));
  } catch {
    return null;
  }
}

async function writeYdocState(ownerId, projectId, filePath, state) {
  const target = ydocStatePath(ownerId, projectId, filePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // Always replaced in one step: a torn history file is thrown away on the
  // next load, and a fresh history doubles the text of anyone holding the old.
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, state);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function dropYdocState(ownerId, projectId, filePath) {
  try {
    await fs.rm(ydocStatePath(ownerId, projectId, filePath), { force: true });
  } catch {
    // best-effort
  }
}

function send(ws, message) {
  if (ws.readyState !== 1) return;
  try {
    ws.send(message);
  } catch {
    // The socket closed between the check and the send.
  }
}

function broadcast(room, message, excludeConn) {
  for (const conn of room.conns.keys()) {
    if (conn !== excludeConn) send(conn, message);
  }
}

// Turns a doc's text into `text` with the smallest single edit, so the doc
// keeps its history and anyone connected sees a normal change.
function applyTextDiff(doc, text) {
  const ytext = doc.getText('content');
  const current = ytext.toString();
  if (current === text) return;
  let start = 0;
  const limit = Math.min(current.length, text.length);
  while (start < limit && current[start] === text[start]) start += 1;
  let end = 0;
  while (
    end < limit - start &&
    current[current.length - 1 - end] === text[text.length - 1 - end]
  ) {
    end += 1;
  }
  doc.transact(() => {
    ytext.delete(start, current.length - start - end);
    ytext.insert(start, text.slice(start, text.length - end));
  });
}

function savedMessage(seq) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SAVED);
  encoding.writeVarUint(encoder, seq);
  return encoding.toUint8Array(encoder);
}

function saveFailedMessage(reason) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SAVE_FAILED);
  encoding.writeVarString(encoder, reason);
  return encoding.toUint8Array(encoder);
}

// What to tell a person, not the raw error: the path in it is the server's.
function describeSaveError(err) {
  if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') return 'the server is out of disk space';
  if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
    return 'the server is not allowed to write this file';
  }
  return 'the server could not write this file';
}

// While a project's files are being replaced nothing is saved; what is in
// memory waits and is saved, merged with the new files, once that is over. It
// can't simply wait in the queue: whoever holds the lock waits for the queue.
function deferUntilUnlocked(room) {
  const lock = projectLocks.get(projectKey(room.ownerId, room.projectId));
  if (!lock) return false;
  lock.then(() => {
    if (!room.closed && room.dirty && !room.persistTimer) schedulePersist(room);
  });
  return true;
}

function persistRoom(room) {
  clearTimeout(room.persistTimer);
  room.persistTimer = null;
  if (deferUntilUnlocked(room)) return Promise.resolve();
  return serialize(room, async () => {
    if (room.closed || deferUntilUnlocked(room)) return;
    // What each tab had sent before this save read the text. A number that
    // arrives while the file is being written belongs to this save only if no
    // edit came with it, which is what `dirty` records.
    let marks;
    try {
      // An outside edit made since the last check is merged in, not overwritten.
      if ((await checkDisk(room)) === 'missing') {
        fileMissing(room);
        return;
      }
      const text = room.doc.getText('content').toString();
      const state = Y.encodeStateAsUpdate(room.doc);
      room.dirty = false;
      marks = new Map([...room.connMeta].map(([ws, meta]) => [ws, meta.seq]));
      // Rewriting identical text would only bump the file's time, which makes
      // other programs watching it think it changed.
      if (text !== room.disk?.text) {
        await writeFileSafely(await resolveUserPath(room.ownerId, room.projectId, room.filePath), text);
      }
      markInSync(room, text, await statFile(room), state);
      // The same state as the text, for the same reason: loading compares them.
      await writeYdocState(room.ownerId, room.projectId, room.filePath, state);
    } catch (err) {
      // Said out loud, to the log and to everyone in the file: this used to be
      // swallowed, and a full disk looked exactly like a successful save.
      room.dirty = true;
      room.saveError = describeSaveError(err);
      log.error({ err, projectId: room.projectId, file: room.filePath }, 'could not save a file');
      broadcast(room, saveFailedMessage(room.saveError));
      if (!room.closed && !room.persistTimer) {
        room.persistTimer = setTimeout(() => persistRoom(room), SAVE_RETRY_MS);
        room.persistTimer.unref?.();
      }
      return;
    }
    room.saveError = null;
    for (const [ws, meta] of room.connMeta) {
      const seq = room.dirty ? marks.get(ws) : meta.seq;
      if (seq != null && seq > (meta.ackedSeq ?? -1)) {
        meta.ackedSeq = seq;
        send(ws, savedMessage(seq));
      }
    }
  });
}

function schedulePersist(room) {
  clearTimeout(room.persistTimer);
  room.persistTimer = setTimeout(() => persistRoom(room), PERSIST_DEBOUNCE_MS);
}

function createRoom(ownerId, projectId, filePath) {
  const doc = new Y.Doc();
  // The server's own (empty) state is left in place on purpose. It is renewed
  // every 15 seconds, and that renewal is the only message a person alone in a
  // file ever receives: without it their browser decides the connection is
  // dead after 30 seconds and reconnects, over and over.
  const awareness = new awarenessProtocol.Awareness(doc);

  const room = {
    ownerId,
    projectId,
    filePath,
    doc,
    awareness,
    conns: new Map(), // ws -> Set<awareness clientID> introduced by that connection
    connMeta: new Map(), // ws -> { userId, email, role, deviceId, sessionEpoch, seq, ackedSeq }
    recentEditors: new Map(), // userId -> { email, at }
    persistTimer: null,
    idleTimer: null,
    disk: null, // { text, mtimeMs, size } as last read from or written to the file
    baseState: null, // the doc's state when its text last matched the file
    pendingStat: null,
    missingSince: null,
    dirty: false, // the doc holds something no save has read yet
    saveError: null,
    closed: false,
    diskQueue: Promise.resolve(),
    diskTimer: null,
  };

  // Only while someone has the file open: an idle room is checked when it is
  // next used, in getRoom and before every save.
  room.diskTimer = setInterval(() => {
    if (room.conns.size === 0 || projectLocks.has(projectKey(ownerId, projectId))) return;
    serialize(room, async () => {
      if (room.closed) return;
      if ((await checkDisk(room, { settled: true })) === 'missing') fileMissing(room);
      // A file that went away and came back still has this room's edits to take.
      else if (room.dirty && !room.persistTimer) schedulePersist(room);
    }).catch((err) => log.warn({ err, projectId, file: filePath }, 'could not check a file for outside changes'));
  }, DISK_CHECK_MS);
  room.diskTimer.unref();

  awareness.on('update', ({ added, updated, removed }, origin) => {
    const changedClients = added.concat(updated, removed);
    if (origin && room.conns.has(origin)) {
      const owned = room.conns.get(origin);
      added.forEach((id) => owned.add(id));
      removed.forEach((id) => owned.delete(id));
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients));
    broadcast(room, encoding.toUint8Array(encoder), origin);
  });

  doc.on('update', (update, origin) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    broadcast(room, encoding.toUint8Array(encoder), origin);

    const meta = origin && room.connMeta.get(origin);
    if (meta) {
      room.recentEditors.set(meta.userId, { email: meta.email, at: Date.now() });
    }

    room.dirty = true;
    schedulePersist(room);
  });

  return room;
}

export async function getRoom(ownerId, projectId, filePath) {
  await projectLocks.get(projectKey(ownerId, projectId));
  const key = roomKey(ownerId, projectId, filePath);
  let room = rooms.get(key);
  if (room) {
    await room.ready;
    const state = await serialize(room, () => (room.closed ? 'closed' : checkDisk(room)));
    if (state === 'missing') closeRoom(room, CLOSE.FILE_GONE, 'file gone');
    if (!room.closed) return room;
  }
  // Another caller may have made the room while this one was waiting.
  room = rooms.get(key);
  if (!room) {
    room = createRoom(ownerId, projectId, filePath);
    rooms.set(key, room);
    room.ready = loadRoom(room);
    startTimers();
  }
  await room.ready;
  return room;
}

async function loadRoom(room) {
  const { ownerId, projectId, filePath } = room;
  const initial = (await readText(room).catch(() => null)) ?? '';
  const savedState = await loadYdocState(ownerId, projectId, filePath);
  let restored = false;
  if (savedState) {
    // A file changed outside collab (git pull, zip upload, an editor on the
    // host) is applied on top of the saved doc rather than replacing it. A
    // fresh doc would share no history with copies held elsewhere, and merging
    // those two would duplicate the whole file.
    try {
      Y.applyUpdate(new Y.Doc(), savedState);
      Y.applyUpdate(room.doc, savedState);
      restored = true;
    } catch {
      await dropYdocState(ownerId, projectId, filePath);
    }
  }
  const before = restored ? room.doc.getText('content').toString() : null;
  if (restored) applyTextDiff(room.doc, initial);
  else if (initial) room.doc.getText('content').insert(0, initial);
  const loadedState = Y.encodeStateAsUpdate(room.doc);
  markInSync(room, initial, await statFile(room).catch(() => null), loadedState);

  // Whatever was just written into the doc (the whole text for a file opened
  // for the first time, the difference for one changed while closed) has ids
  // made up on the spot. They are saved before anyone can connect and copy
  // them: were this room dropped or the server stopped first, the next load
  // would make up different ids for the same text, and a browser holding the
  // first set would end up with that text twice.
  const changed = restored ? before !== initial : Boolean(initial);
  if (changed) {
    try {
      await writeYdocState(ownerId, projectId, filePath, Y.encodeStateAsUpdate(room.doc));
    } catch (err) {
      // Left dirty: the save already scheduled by the change tries again.
      log.warn({ err, projectId, file: filePath }, "could not save a file's history");
      return;
    }
  }
  // Loading is not an edit, so there is nothing left for a save to do.
  room.dirty = false;
  clearTimeout(room.persistTimer);
  room.persistTimer = null;
}

export function addConnection(room, ws, userId, email, role = 'editor', extra = {}) {
  clearTimeout(room.idleTimer);
  room.idleTimer = null;
  room.conns.set(ws, new Set());
  room.connMeta.set(ws, { userId, email, role, seq: null, ackedSeq: null, alive: true, ...extra });
  ws.on?.('pong', () => {
    const meta = room.connMeta.get(ws);
    if (meta) meta.alive = true;
  });
  roomEvents.emit('join', room);
}

export function removeConnection(room, ws) {
  if (!room.conns.has(ws)) return;
  const owned = room.conns.get(ws);
  room.conns.delete(ws);
  room.connMeta.delete(ws);
  if (owned) {
    awarenessProtocol.removeAwarenessStates(room.awareness, Array.from(owned), null);
  }
  roomEvents.emit('leave', room);
  if (room.conns.size === 0 && !room.closed) {
    clearTimeout(room.idleTimer);
    room.idleTimer = setTimeout(() => {
      releaseRoom(room).catch((err) => log.warn({ err }, 'could not release an idle file'));
    }, ROOM_IDLE_MS);
    room.idleTimer.unref?.();
  }
}

// Two copies of a file are safe to merge only if they grew from one history.
// Merging unrelated ones leaves the whole text in the file twice. The writers
// recorded in each copy show it: related copies always share one.
function unrelated(clientVector, doc) {
  const theirs = Y.decodeStateVector(clientVector);
  const ours = Y.decodeStateVector(Y.encodeStateVector(doc));
  if (theirs.size === 0 || ours.size === 0) return false;
  return ![...theirs.keys()].some((client) => ours.has(client));
}

// A cursor is whatever the browser says it is, so two things are enforced
// here: a connection can only speak for cursors it introduced, and the name on
// each one is the account that connection signed in as. Otherwise any member
// could show up in a file as any other, or wipe their cursor away.
function sanitizeAwareness(room, ws, update) {
  const meta = room.connMeta.get(ws);
  const owned = room.conns.get(ws);
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  const kept = [];
  for (let i = 0; i < count; i += 1) {
    const clientId = decoding.readVarUint(decoder);
    const clock = decoding.readVarUint(decoder);
    const raw = decoding.readVarString(decoder);
    if (raw.length > MAX_AWARENESS_STATE_BYTES) continue;
    if (!owned.has(clientId)) {
      const holder = [...room.conns].find(([, ids]) => ids.has(clientId))?.[0];
      if (holder) {
        // The same person's tab coming back over a new connection, before the
        // old one has been noticed as dead, takes its cursor with it.
        if (room.connMeta.get(holder)?.userId !== meta.userId) continue;
        room.conns.get(holder).delete(clientId);
        owned.add(clientId);
      }
    }
    let state = JSON.parse(raw);
    if (state !== null && typeof state === 'object') {
      const user = state.user && typeof state.user === 'object' ? state.user : {};
      state = { ...state, user: { ...user, name: meta.email, id: meta.userId } };
    } else {
      state = null;
    }
    kept.push([clientId, clock, JSON.stringify(state)]);
  }
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, kept.length);
  for (const [clientId, clock, state] of kept) {
    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, state);
  }
  return kept.length > 0 ? encoding.toUint8Array(encoder) : null;
}

// Viewers can request the doc's state (syncStep1, so they still get the
// initial content and any live edits broadcast to them) but syncStep2/
// update submessages carry actual mutations — dropped here rather than in
// the API layer, since the API's write checks alone don't stop a viewer
// from opening the websocket directly and pushing a Yjs update.
export function handleMessage(room, ws, data) {
  const meta = room.connMeta.get(ws);
  // Already removed from the room (access taken away, file gone): whatever was
  // still on its way is not applied.
  if (!meta || room.closed) return;
  const message = data instanceof Uint8Array ? data : new Uint8Array(data);
  const decoder = decoding.createDecoder(message);
  const messageType = decoding.readVarUint(decoder);
  const role = meta.role ?? 'editor';

  if (messageType === MESSAGE_SYNC) {
    const subType = decoding.readVarUint(decoder);
    if (role === 'viewer' && subType !== syncProtocol.messageYjsSyncStep1) {
      return;
    }

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    switch (subType) {
      case syncProtocol.messageYjsSyncStep1: {
        // Asked before anything of theirs is applied: a tab still holding the
        // history from before a restore, or of a file since deleted and made
        // again, is sent away to start clean instead of being merged.
        const vector = decoding.readVarUint8Array(decoding.clone(decoder));
        if (unrelated(vector, room.doc)) {
          ws.close(CLOSE.REPLACED, 'file replaced');
          // Out of the room now, not when the close completes: its answer to
          // our own question is already on the way and carries that history.
          removeConnection(room, ws);
          return;
        }
        syncProtocol.readSyncStep1(decoder, encoder, room.doc);
        break;
      }
      case syncProtocol.messageYjsSyncStep2:
        syncProtocol.readSyncStep2(decoder, room.doc, ws);
        break;
      case syncProtocol.messageYjsUpdate:
        syncProtocol.readUpdate(decoder, room.doc, ws);
        break;
      default:
        throw new Error('Unknown sync message type');
    }
    if (encoding.length(encoder) > 1) {
      send(ws, encoding.toUint8Array(encoder));
    }
  } else if (messageType === MESSAGE_AWARENESS) {
    const update = sanitizeAwareness(room, ws, decoding.readVarUint8Array(decoder));
    if (update) awarenessProtocol.applyAwarenessUpdate(room.awareness, update, ws);
  } else if (messageType === MESSAGE_SAVED) {
    meta.seq = decoding.readVarUint(decoder);
    if (room.saveError) {
      send(ws, saveFailedMessage(room.saveError));
    } else if (!room.dirty && !room.persistTimer) {
      // Nothing waiting to be written, so everything they sent is on disk,
      // unless a save is in the middle of writing: that one will answer.
      serialize(room, () => {
        if (room.closed || room.dirty || room.saveError || !room.connMeta.has(ws)) return;
        if (meta.seq > (meta.ackedSeq ?? -1)) {
          meta.ackedSeq = meta.seq;
          send(ws, savedMessage(meta.seq));
        }
      });
    }
  }
}

export function sendInitialState(room, ws) {
  const syncEncoder = encoding.createEncoder();
  encoding.writeVarUint(syncEncoder, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(syncEncoder, room.doc);
  send(ws, encoding.toUint8Array(syncEncoder));

  const states = room.awareness.getStates();
  if (states.size > 0) {
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      awarenessEncoder,
      awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(states.keys()))
    );
    send(ws, encoding.toUint8Array(awarenessEncoder));
  }
}

export function getRecentEditors(ownerId, projectId, filePath) {
  const room = rooms.get(roomKey(ownerId, projectId, filePath));
  if (!room) return [];
  const cutoff = Date.now() - RECENT_EDITORS_TTL_MS;
  const editors = [];
  for (const [userId, { email, at }] of room.recentEditors) {
    if (at >= cutoff) editors.push({ userId, email, at });
  }
  editors.sort((a, b) => b.at - a.at);
  return editors;
}

// Who has each file of a project open right now, for the file list.
export function getPresence(ownerId, projectId) {
  const files = {};
  for (const [, room] of roomsOf(ownerId, projectId)) {
    const people = new Map();
    for (const meta of room.connMeta.values()) people.set(meta.userId, meta.email);
    if (people.size > 0) files[room.filePath] = [...people].map(([userId, email]) => ({ userId, email }));
  }
  return files;
}

// Flushes every live room for a project to disk immediately — used before
// operations that read the working tree directly (compile, git status/
// commit/push) so they see the latest collaborative edits even if the
// debounce window hasn't elapsed yet.
export async function flushProject(ownerId, projectId) {
  await projectLocks.get(projectKey(ownerId, projectId));
  const pending = [];
  for (const [, room] of roomsOf(ownerId, projectId)) {
    if (room.persistTimer || room.dirty) pending.push(persistRoom(room));
  }
  await Promise.all(pending);
}

// Everything still in memory goes to disk and every editor is told to come
// back. Run on shutdown: a restart used to drop whatever was typed in the last
// two seconds, and tabs only noticed when their next message went nowhere.
export async function shutdown() {
  stopTimers();
  const all = [...rooms.values()];
  await Promise.all(all.map((room) => (room.persistTimer || room.dirty ? persistRoom(room) : room.diskQueue)));
  for (const room of all) closeRoom(room, 1012, 'server restarting');
}

// Saves a room now and frees it if nobody is editing. Background sync touches
// every text file in a project and shouldn't leave them all in memory.
export async function releaseRoom(room) {
  await persistRoom(room);
  const key = roomKey(room.ownerId, room.projectId, room.filePath);
  // A failed save keeps the room: it is the only copy of what was typed.
  if (room.conns.size === 0 && !room.dirty && !room.closed && rooms.get(key) === room) {
    closeRoom(room);
  }
}

// One round of the merge a laptop runs for a file: its changes go in, and what
// it hasn't seen comes back. Works with the room rather than the file so people
// editing right now see the result live.
export async function exchangeDoc(ownerId, projectId, filePath, { stateVector, update }) {
  const room = await getRoom(ownerId, projectId, filePath);
  if (update) Y.applyUpdate(room.doc, update, 'sync');
  const result = {
    stateVector: Y.encodeStateVector(room.doc),
    update: Y.encodeStateAsUpdate(room.doc, stateVector ?? undefined),
  };
  await releaseRoom(room);
  return result;
}

// Replaces a file's text while keeping its history.
export async function replaceText(ownerId, projectId, filePath, text) {
  const room = await getRoom(ownerId, projectId, filePath);
  applyTextDiff(room.doc, text);
  await releaseRoom(room);
}

// Runs something that writes a file directly (an upload, a save through the
// API) in turn with that file's own saves, then has an open room read the
// result at once rather than at its next check.
export async function withFile(ownerId, projectId, filePath, fn) {
  const room = rooms.get(roomKey(ownerId, projectId, filePath));
  if (!room || room.closed) return fn();
  await room.ready;
  const result = await serialize(room, fn);
  serialize(room, async () => {
    if (room.closed) return;
    if ((await checkDisk(room)) === 'missing') fileMissing(room);
  }).catch(() => {});
  return result;
}

// After this nothing of the room reaches the disk or its editors: a save
// already waiting sees `closed` and stops.
function closeRoom(room, code = CLOSE.REPLACED, reason = 'file replaced') {
  if (room.closed) return;
  room.closed = true;
  clearTimeout(room.persistTimer);
  clearTimeout(room.idleTimer);
  clearInterval(room.diskTimer);
  room.persistTimer = null;
  const key = roomKey(room.ownerId, room.projectId, room.filePath);
  if (rooms.get(key) === room) rooms.delete(key);
  for (const conn of [...room.conns.keys()]) {
    try {
      conn.close(code, reason);
    } catch {
      // already closing
    }
    removeConnection(room, conn);
  }
  room.awareness.destroy();
  room.doc.destroy();
}

// Takes on another copy's history for a file, used when the two share none (a
// version restore on the server starts a new one). Open editors are sent away
// because their own saved doc belongs to the old history; the generation bump
// gives them a new local store when they come back.
export async function adoptDoc(ownerId, projectId, filePath, update) {
  const room = rooms.get(roomKey(ownerId, projectId, filePath));
  if (room) {
    closeRoom(room);
    await room.diskQueue;
  }

  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  await fs.writeFile(await resolveUserPath(ownerId, projectId, filePath), doc.getText('content').toString());
  await writeYdocState(ownerId, projectId, filePath, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await updateManifest(ownerId, projectId, (manifest) => ({
    ...manifest,
    collabGeneration: (manifest.collabGeneration ?? 0) + 1,
  }));
}

function pathMatches(filePath, relPath) {
  return filePath === relPath || filePath.startsWith(`${relPath}/`);
}

// A deleted file's room must not write it back on its next save, and its
// history is dropped with it. Used by sync, where the laptop's copy and the
// server's have to agree that the file's history is over.
export async function forgetFile(ownerId, projectId, filePath) {
  const room = rooms.get(roomKey(ownerId, projectId, filePath));
  if (room) {
    closeRoom(room, CLOSE.FILE_GONE, 'file deleted');
    await room.diskQueue;
  }
  await dropYdocState(ownerId, projectId, filePath);
}

// Closes the rooms of a file, or of everything under a folder, that is about
// to be deleted through the interface. Call before removing it from disk.
//
// The saved history stays behind on purpose. A file made again under the same
// name then continues from it, so a browser that still holds the old text
// (every tab keeps its own copy for working offline) merges cleanly instead of
// pouring the deleted text back into the new file.
export async function closePath(ownerId, projectId, relPath, reasonFor = () => 'file deleted') {
  const closing = [];
  for (const [, room] of roomsOf(ownerId, projectId)) {
    if (!pathMatches(room.filePath, relPath)) continue;
    closeRoom(room, CLOSE.FILE_GONE, reasonFor(room));
    closing.push(room.diskQueue);
  }
  await Promise.all(closing);
}

// Before a rename: what is in memory is written to the old name, the editors
// are sent away, and afterwards the history follows the file to its new name,
// so the file stays the same document for anyone who had it. They are told
// the new name ("moved <path>") so their editor can follow the file there,
// bringing along anything typed in the moment the rename took.
export async function beforeMove(ownerId, projectId, oldPath, newPath) {
  const moving = roomsOf(ownerId, projectId).filter(([, room]) => pathMatches(room.filePath, oldPath));
  await Promise.all(moving.map(([, room]) => (room.persistTimer || room.dirty ? persistRoom(room) : room.diskQueue)));
  await closePath(ownerId, projectId, oldPath, (room) => {
    const reason = `moved ${newPath}${room.filePath.slice(oldPath.length)}`;
    // A close reason is limited to 123 bytes by the WebSocket protocol.
    return newPath && Buffer.byteLength(reason) <= 123 ? reason : 'file moved';
  });
}

export async function afterMove(ownerId, projectId, oldPath, newPath) {
  const dir = ydocDir(ownerId, projectId);
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of names) {
    if (!name.endsWith('.bin')) continue;
    let filePath;
    try {
      filePath = decodeURIComponent(name.slice(0, -4));
    } catch {
      continue;
    }
    if (!pathMatches(filePath, oldPath)) continue;
    const moved = newPath + filePath.slice(oldPath.length);
    await fs.rename(path.join(dir, name), ydocStatePath(ownerId, projectId, moved)).catch(() => {});
  }
}

// Holds a project still while `fn` replaces its files. Rooms opened meanwhile
// wait, and saves wait, so neither sees a project that is half one version and
// half another.
export async function withProjectLock(ownerId, projectId, fn) {
  const key = projectKey(ownerId, projectId);
  // Asked again after every wait: several may have been waiting for the same
  // lock, and only the first of them to wake up gets it.
  while (projectLocks.has(key)) await projectLocks.get(key);
  let release;
  const lock = new Promise((resolve) => {
    release = resolve;
  });
  projectLocks.set(key, lock);
  try {
    // A save that had already started finishes first; later ones see the lock.
    await Promise.all(roomsOf(ownerId, projectId).map(([, room]) => room.diskQueue));
    return await fn();
  } finally {
    if (projectLocks.get(key) === lock) projectLocks.delete(key);
    release();
  }
}

// Has every open room of a project read its file again now, after something
// (a git pull) changed files underneath them. The change is merged in like any
// outside edit, so the rooms keep their history and their editors.
export async function rereadProject(ownerId, projectId) {
  await Promise.all(
    roomsOf(ownerId, projectId).map(([, room]) =>
      serialize(room, async () => {
        if (room.closed) return;
        if ((await checkDisk(room)) === 'missing') closeRoom(room, CLOSE.FILE_GONE, 'file gone');
      }).catch(() => {})
    )
  );
}

// Called around a version restore, which overwrites files on disk out from
// under any live Y.Doc. Disconnects every connection for the project (they
// reconnect automatically and get a fresh room seeded from the restored
// file) and discards the in-memory rooms so stale CRDT state can't later
// get persisted back over the restored content.
//
// Resolves once nothing of the old rooms can still touch the disk: a save
// that had already started is waited for, and the saved histories are gone.
export function invalidateProject(ownerId, projectId, code = CLOSE.REPLACED, reason = 'file replaced') {
  const closing = [];
  for (const [, room] of roomsOf(ownerId, projectId)) {
    closeRoom(room, code, reason);
    closing.push(room.diskQueue);
  }
  // The saved doc binaries describe pre-restore content.
  return Promise.all(closing).then(() =>
    fs.rm(ydocDir(ownerId, projectId), { recursive: true, force: true }).catch(() => {})
  );
}

// A deleted project: everyone is sent away and nothing is written afterwards.
export async function closeProject(ownerId, projectId) {
  const closing = [];
  for (const [, room] of roomsOf(ownerId, projectId)) {
    closeRoom(room, CLOSE.ACCESS_REMOVED, 'project deleted');
    closing.push(room.diskQueue);
  }
  await Promise.all(closing);
}

// Applies a change in who may do what to connections that are already open.
// The role used to be read once, when the socket opened, so someone removed
// from a project, made a viewer, or disabled kept full write access for as
// long as they left the tab open.
export async function revalidateConnections({ ownerId, projectId, userId } = {}) {
  const manifests = new Map();
  const users = new Map();
  const cached = async (map, key, load) => {
    if (!map.has(key)) map.set(key, await load().catch(() => null));
    return map.get(key);
  };
  for (const room of [...rooms.values()]) {
    if (ownerId && (room.ownerId !== ownerId || room.projectId !== projectId)) continue;
    for (const [ws, meta] of [...room.connMeta]) {
      if (userId && meta.userId !== userId) continue;
      const manifest = await cached(manifests, projectKey(room.ownerId, room.projectId), () =>
        readManifest(room.ownerId, room.projectId)
      );
      const user = await cached(users, meta.userId, () => findUserById(meta.userId));
      let role = manifest && user && !user.disabled ? resolveRole(manifest, user.id) : null;
      if (role && meta.deviceId && !(await deviceExists(meta.deviceId))) role = null;
      if (role && !meta.deviceId && (meta.sessionEpoch ?? 0) !== (user.sessionEpoch ?? 0)) role = null;
      if (!room.connMeta.has(ws)) continue;
      if (!role) {
        ws.close(CLOSE.ACCESS_REMOVED, 'access removed');
        removeConnection(room, ws);
      } else if (role !== meta.role) {
        // Applied here and now, then the tab is asked to reconnect so its
        // interface matches what it may do.
        meta.role = role;
        ws.close(CLOSE.ACCESS_CHANGED, 'access changed');
        removeConnection(room, ws);
      }
    }
  }
}

let sweepTimer = null;
let heartbeatTimer = null;

function startTimers() {
  sweepTimer ??= setInterval(() => {
    if (rooms.size > 0) revalidateConnections().catch((err) => log.warn({ err }, 'access check failed'));
  }, ACCESS_SWEEP_MS);
  sweepTimer.unref();
  heartbeatTimer ??= setInterval(() => {
    for (const room of rooms.values()) {
      for (const [ws, meta] of [...room.connMeta]) {
        if (typeof ws.ping !== 'function') continue;
        if (!meta.alive) {
          ws.terminate();
          continue;
        }
        meta.alive = false;
        try {
          ws.ping();
        } catch {
          // closing already
        }
      }
    }
  }, HEARTBEAT_MS);
  heartbeatTimer.unref();
}

function stopTimers() {
  clearInterval(sweepTimer);
  clearInterval(heartbeatTimer);
  sweepTimer = null;
  heartbeatTimer = null;
}

// For tests and the admin's own curiosity: how many files are held in memory.
export function roomCount() {
  return rooms.size;
}
