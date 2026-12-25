import * as collab from '../lib/collab.js';
import { requireProjectAccess } from '../lib/authMiddleware.js';
import { findUserById } from '../lib/auth.js';

// What a tab may send before its room is ready. The opening messages are two
// small ones; anything past this is not a browser.
const MAX_EARLY_MESSAGES = 32;
const MAX_EARLY_BYTES = 4 * 1024 * 1024;

export default async function collabRoutes(app) {
  collab.setLogger(app.log);

  app.get('/ws/:id/*', { websocket: true, config: { allowDevice: true }, preHandler: requireProjectAccess }, async (ws, req) => {
    const filePath = req.params['*'];

    // The client fires its syncStep1 the instant the socket opens — often
    // before the awaits below finish (getRoom reads the file from disk the
    // first time a room is created). The message handler must be attached
    // from the very first tick, buffering anything that arrives early, or
    // that opening sync request is silently dropped and the client hangs
    // at "syncing" until it reconnects against the now-cached room.
    let room = null;
    let closed = false;
    let early = [];
    let earlyBytes = 0;

    const dispatch = (data) => {
      // A malformed or unknown frame must never escape the handler — a
      // throw here is an uncaught exception that takes down the process.
      try {
        collab.handleMessage(room, ws, data);
      } catch {
        ws.close(1003, 'invalid message');
      }
    };

    ws.on('message', (data) => {
      if (room) return dispatch(data);
      earlyBytes += data.length ?? data.byteLength ?? 0;
      if (early.length >= MAX_EARLY_MESSAGES || earlyBytes > MAX_EARLY_BYTES) {
        early = [];
        return ws.close(1009, 'too much sent before the file was ready');
      }
      early.push(data);
    });
    ws.on('close', () => {
      closed = true;
      if (room) collab.removeConnection(room, ws);
    });
    ws.on('error', () => {});

    try {
      const user = await findUserById(req.userId);
      // Refused rather than created: a room for a file that isn't there used to
      // write it into existence, which is how a file renamed or deleted by one
      // person came back from another person's open tab.
      const kind = await collab.describeFile(req.ownerId, req.params.id, filePath);
      if (kind === 'missing') return ws.close(collab.CLOSE.FILE_GONE, 'file gone');
      if (kind === 'not-text') return ws.close(collab.CLOSE.NOT_TEXT, 'not a text file');

      const readyRoom = await collab.getRoom(req.ownerId, req.params.id, filePath);
      if (closed) return undefined;
      // The file was renamed, deleted or restored while it was being opened.
      // Joining the room that ended would leave this tab talking to nobody, so
      // it is asked to connect again and finds out what became of the file.
      if (readyRoom.closed) return ws.close(1012, 'file changed while opening');

      collab.addConnection(readyRoom, ws, req.userId, user?.email ?? 'unknown', req.projectRole, {
        deviceId: req.deviceId ?? null,
        sessionEpoch: user?.sessionEpoch ?? 0,
      });
      room = readyRoom;
      collab.sendInitialState(room, ws);
      const waiting = early;
      early = [];
      for (const data of waiting) dispatch(data);
    } catch (err) {
      req.log.warn({ err }, 'could not open a file for editing');
      ws.close(1011, 'could not open this file');
    }
    return undefined;
  });

  app.get('/api/projects/:id/recent-editors/*', { preHandler: requireProjectAccess }, async (req) => {
    return collab.getRecentEditors(req.ownerId, req.params.id, req.params['*']);
  });

  // Who is in which file right now, so the file list can show it.
  app.get('/api/projects/:id/presence', { preHandler: requireProjectAccess }, async (req) => {
    return collab.getPresence(req.ownerId, req.params.id);
  });
}
