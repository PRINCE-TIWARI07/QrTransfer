import crypto from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';

const app = express();
app.disable('x-powered-by');

// The production UI is often hosted on Vercel while this WebSocket service is
// hosted elsewhere. Session IDs are opaque and short-lived; allow that UI to
// call the session endpoint across origins.
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || '*';
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', FRONTEND_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// No request body parsing is needed: session creation takes no body and
// signaling runs over the WebSocket connection.
app.use(express.static('public'));

const SESSION_TTL_MS = 10 * 60 * 1000;
const ROLES = new Set(['sender', 'receiver']);
const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);
const sessions = new Map();
const makeId = () => crypto.randomBytes(5).toString('base64url').toUpperCase();

app.post('/session', (_req, res) => {
  let id;
  do id = makeId(); while (sessions.has(id));

  const session = { createdAt: Date.now(), sender: null, receiver: null, timer: null };
  session.timer = setTimeout(() => closeSession(id), SESSION_TTL_MS);
  session.timer.unref();
  sessions.set(id, session);
  res.status(201).json({ id, expiresIn: SESSION_TTL_MS / 1000 });
});

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => {
  console.log(`QuickTransfer ready at http://localhost:${port}`);
});
// Signaling messages are tiny; disable Nagle batching to keep negotiation snappy.
server.on('connection', socket => socket.setNoDelay(true));

const wss = new WebSocketServer({
  server,
  path: '/signal',
  perMessageDeflate: false,
  maxPayload: 64 * 1024,
});

function send(ws, message) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  clearTimeout(session.timer);
  send(session.sender, { type: 'peer-left' });
  send(session.receiver, { type: 'peer-left' });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('session');
  const role = url.searchParams.get('role');
  const session = sessions.get(id);

  if (!session || Date.now() - session.createdAt > SESSION_TTL_MS || !ROLES.has(role)) {
    send(ws, { type: 'error', message: 'This transfer session has expired.' });
    ws.close();
    return;
  }

  if (session[role]) {
    send(ws, { type: 'error', message: `A ${role} is already connected.` });
    ws.close();
    return;
  }

  session[role] = ws;
  send(ws, { type: 'ready', role });

  const other = role === 'sender' ? session.receiver : session.sender;
  if (other) {
    send(other, { type: 'peer-joined' });
    send(ws, { type: 'peer-joined' });
  }

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (!message || !SIGNAL_TYPES.has(message.type)) return;
    send(role === 'sender' ? session.receiver : session.sender, message);
  });

  ws.on('close', () => {
    if (sessions.get(id)?.[role] === ws) closeSession(id);
  });

  ws.on('error', () => {
    // A following close event removes the session.
  });
});
