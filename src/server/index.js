// Periferia imperativa: HTTP estático, WebSocket, heartbeat, logs y señales del SO.
// Aquí NO hay reglas de negocio: solo se conectan efectos con el pipeline reactivo.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { createPipeline } from './pipeline.js';
import { getBoard } from '../core/rooms.js';
import { pickUserColor, uniqueName } from '../core/presence.js';
import { initialMetrics } from '../core/metrics.js';

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');
const HEARTBEAT_MS = 15000;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
};

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const pipeline = createPipeline();
const connections = new Map(); // id -> conn
let metrics = initialMetrics();

// ---------- HTTP (estático + /health + /metrics) ----------
const server = http.createServer(async (req, res) => {
  const reply = (status, body, type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS });
    res.end(body);
  };
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/health') return reply(200, 'ok');
    if (pathname === '/metrics') return reply(200, JSON.stringify({ ...metrics, connections: connections.size }), 'application/json');
    const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return reply(403, 'Prohibido');
    const data = await readFile(file); // asíncrono: no bloquea el event loop
    return reply(200, data, MIME[path.extname(file)] ?? 'application/octet-stream');
  } catch {
    return reply(404, 'No encontrado');
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

const send = (conn, payload) => {
  if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(payload));
};
const membersOf = (room) => [...connections.values()].filter((c) => c.joined && c.room === room);
const describe = (c) => ({ id: c.id, user: c.user, color: c.color });
const broadcast = (room, payload, exceptId) =>
  membersOf(room).forEach((c) => c.id !== exceptId && send(c, payload));

const leaveRoom = (conn) => {
  if (!conn.joined) return;
  conn.joined = false;
  broadcast(conn.room, { type: 'user-left', id: conn.id });
  pipeline.disconnect$.next(conn.id); // libera el grupo de throttle de cursores
  log(`- ${conn.user} salió de ${conn.room}`);
};

wss.on('connection', (ws) => {
  const conn = { id: randomUUID().slice(0, 8), ws, joined: false, room: null, user: null, color: null, alive: true };
  connections.set(conn.id, conn);

  ws.on('pong', () => { conn.alive = true; });
  ws.on('message', (data, isBinary) => {
    pipeline.inbound$.next({ conn, raw: isBinary ? null : data.toString('utf8') });
  });
  ws.on('close', () => {
    leaveRoom(conn);
    connections.delete(conn.id);
  });
  ws.on('error', (e) => log('[ws] error de conexión', e.message));
});

// ---------- Consumidores del pipeline (cada suscripción queda en pipeline.subs) ----------
const listen = (label, stream$, handler) =>
  pipeline.subs.add(
    stream$.subscribe({
      next: (value) => {
        try { handler(value); } catch (e) { console.error(`[${label}] error en el manejador`, e); }
      },
      error: (e) => console.error(`[${label}] el flujo terminó con error`, e),
    }),
  );

listen('invalid', pipeline.invalid$, ({ conn, error }) => send(conn, { type: 'error', error }));

listen('notJoined', pipeline.notJoined$, ({ conn }) =>
  send(conn, { type: 'error', error: { code: 'NOT_JOINED', message: 'Primero debes unirte a una sala.' } }));

listen('pings', pipeline.pings$, ({ conn }) => send(conn, { type: 'pong' }));

listen('joins', pipeline.joins$, ({ conn, msg }) => {
  leaveRoom(conn); // por si cambia de sala o repite el join
  const others = membersOf(msg.room);
  conn.room = msg.room;
  conn.user = uniqueName(msg.user, others.map((c) => c.user));
  conn.color = pickUserColor(others.map((c) => c.color));
  conn.joined = true;
  send(conn, {
    type: 'joined',
    you: describe(conn),
    room: conn.room,
    board: getBoard(pipeline.getRooms(), conn.room), // estado vigente (también en reconexión)
    users: membersOf(conn.room).map(describe),
  });
  broadcast(conn.room, { type: 'user-joined', user: describe(conn) }, conn.id);
  log(`+ ${conn.user} entró a ${conn.room} (${membersOf(conn.room).length} conectados)`);
});

listen('syncs', pipeline.syncs$, ({ conn }) =>
  send(conn, { type: 'state', board: getBoard(pipeline.getRooms(), conn.room) }));

// Consumidor 1 de results$: SINCRONIZACIÓN
listen('sync', pipeline.results$, ({ result, ev }) => {
  if (result.ok) {
    const { entry, change } = result.value;
    broadcast(ev.room, { type: 'applied', entry, change });
    send(ev.conn, { type: 'ack', opId: ev.opId, seq: entry.seq, conflict: entry.conflict });
    if (entry.conflict) log(`! conflicto en ${ev.room}: ${ev.user} sobrescribió a ${entry.conflict.overwrittenUser}`);
  } else {
    send(ev.conn, { type: 'rejected', opId: ev.opId, error: result.error });
  }
});

// Consumidor 2 de results$: MÉTRICAS
listen('metrics', pipeline.metrics$, (m) => { metrics = m; });
listen('throughput', pipeline.throughput$, ({ ops, rejected, conflicts, windowMs }) =>
  log(`[métricas] ${ops} ops en ${windowMs / 1000}s (${rejected} rechazadas, ${conflicts} conflictos)`));

// Presencia (cursores ya throttleados por conexión)
listen('cursors', pipeline.cursors$, ({ conn, msg }) =>
  conn.joined &&
  broadcast(conn.room, { type: 'cursor', id: conn.id, user: conn.user, color: conn.color, x: msg.x, y: msg.y }, conn.id));

// ---------- Heartbeat: detecta conexiones muertas ----------
const heartbeat = setInterval(() => {
  connections.forEach((c) => {
    if (!c.alive) return c.ws.terminate();
    c.alive = false;
    c.ws.ping();
  });
}, HEARTBEAT_MS);

// ---------- Arranque y apagado ordenado ----------
server.listen(PORT, () => {
  log(`SyncBoard escuchando en http://localhost:${PORT}`);
  log(`Para compartirlo:  cloudflared tunnel --url http://localhost:${PORT}`);
});

const shutdown = () => {
  log('Cerrando servidor...');
  clearInterval(heartbeat);
  pipeline.destroy(); // libera TODAS las suscripciones RxJS
  wss.clients.forEach((c) => c.close(1001, 'servidor cerrando'));
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
