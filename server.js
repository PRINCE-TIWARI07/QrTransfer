import crypto from 'node:crypto';
import os from 'node:os';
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
const HEARTBEAT_MS = 30 * 1000;
const ROLES = new Set(['sender', 'receiver']);
const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);
const sessions = new Map();
const makeId = () => crypto.randomBytes(5).toString('base64url').toUpperCase();

function findLanAddress() {
  const candidates = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal || address.address.startsWith('169.254.')) continue;
      candidates.push(address.address);
    }
  }
  return candidates.find(address => address.startsWith('192.168.')
    || address.startsWith('10.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(address)) || candidates[0] || null;
}

// Used by the local frontend so a phone can scan a LAN URL instead of localhost.
app.get('/network', (req, res) => {
  const address = findLanAddress();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ origin: address ? `http://${address}:${req.socket.localPort}` : null });
});

app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, sessions: sessions.size, uptime: Math.round(process.uptime()) });
});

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
const server = app.listen(port, '0.0.0.0', () => {
  const lanAddress = findLanAddress();
  console.log(`QuickTransfer ready at http://localhost:${port}`);
  if (lanAddress) console.log(`On your network: http://${lanAddress}:${port}`);
});

server.on('error', error => {
  console.error('Server error:', error.message);
  if (error.code === 'EADDRINUSE' || error.code === 'EACCES') process.exit(1);
});
// Signaling messages are tiny; disable Nagle batching to keep negotiation snappy.
server.on('connection', socket => socket.setNoDelay(true));

const wss = new WebSocketServer({
  server,
  path: '/signal',
  perMessageDeflate: false,
  maxPayload: 64 * 1024,
});

wss.on('error', error => {
  console.error('WebSocket server error:', error.message);
});

function send(ws, message) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The client is closing; the close handler cleans up the session.
  }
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
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    ws.close();
    return;
  }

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
    try {
      const message = JSON.parse(raw);
      if (!message || !SIGNAL_TYPES.has(message.type)) return;
      send(role === 'sender' ? session.receiver : session.sender, message);
    } catch {
      // Ignore malformed signaling messages instead of crashing the server.
    }
  });

  ws.on('close', () => {
    if (sessions.get(id)?.[role] === ws) closeSession(id);
  });

  ws.on('error', () => {
    // A following close event removes the session.
  });
});

// Remove clients that disappeared without closing their socket, so their
// session slots and timers do not linger forever.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref();

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; shutting down.`);

  clearInterval(heartbeat);
  for (const session of sessions.values()) clearTimeout(session.timer);
  sessions.clear();

  for (const client of wss.clients) {
    try { client.close(1001, 'Server restarting'); } catch {}
  }
  wss.close();
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error);
  process.exit(1);
});
process.on('unhandledRejection', error => {
  console.error('Unhandled rejection:', error);
});
