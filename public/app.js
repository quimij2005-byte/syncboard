// Cliente SyncBoard (periferia imperativa del navegador).
// El servidor es la fuente de verdad: el cliente solo dibuja el estado que éste confirma
// (con vista previa local mientras se arrastra/dibuja).
const W = 1600, H = 900;
const ACK_TIMEOUT_MS = 5000;     // espera asíncrona con límite de tiempo
const SIM_LATENCY_MS = 3000;
const MAX_POINTS = 2000;
const CURSOR_EVERY_MS = 40;

const $ = (id) => document.getElementById(id);
const canvas = $('board');
const ctx = canvas.getContext('2d');
canvas.width = W;
canvas.height = H;

const uid = () =>
  (globalThis.crypto?.randomUUID?.().replace(/-/g, '').slice(0, 16)) ||
  Math.random().toString(36).slice(2, 12) + Date.now().toString(36);

const state = {
  ws: null, room: null, user: null, you: null,
  everJoined: false, shouldReconnect: false, attempts: 0, reconnectTimer: null,
  board: { version: 0, elements: {}, order: [], history: [] },
  users: new Map(), cursors: new Map(),
  tool: 'select', color: '#2563eb', size: 4,
  selectedId: null, draft: null, drag: null, previews: new Map(),
  pending: new Map(), dirty: true, lastCursorSent: 0,
};

// ---------- utilidades de UI ----------
function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 5000);
}
const invalidate = () => { state.dirty = true; };

function setStatus(kind, text) {
  const pill = $('statusPill');
  pill.className = `pill ${kind}`;
  pill.textContent = text;
}
function updatePending() {
  $('pendingLabel').textContent = state.pending.size ? `Pendientes: ${state.pending.size}` : '';
}
function updateVersion() { $('versionLabel').textContent = `v${state.board.version}`; }

// ---------- conexión, reconexión ----------
const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const isOpen = () => state.ws && state.ws.readyState === WebSocket.OPEN;
function send(payload) {
  if (!isOpen()) return false;
  state.ws.send(JSON.stringify(payload));
  return true;
}

function connect() {
  clearTimeout(state.reconnectTimer);
  setStatus('connecting', state.everJoined ? 'Reconectando…' : 'Conectando…');
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  ws.onopen = () => send({ type: 'join', room: state.room, user: state.user });
  ws.onmessage = (e) => {
    try { handle(JSON.parse(e.data)); } catch (err) { console.error('mensaje inválido', err); }
  };
  ws.onclose = () => {
    if (state.ws !== ws) return; // socket viejo
    failAllPending('Conexión perdida');
    state.cursors.clear();
    state.users.clear();
    renderUsers();
    invalidate();
    setStatus('offline', 'Sin conexión');
    if (state.shouldReconnect) scheduleReconnect();
  };
  ws.onerror = () => {}; // el cierre se maneja en onclose
}

function scheduleReconnect() {
  const delay = Math.min(500 * 2 ** state.attempts, 8000); // backoff exponencial
  state.attempts += 1;
  setStatus('connecting', `Reconectando en ${Math.ceil(delay / 1000)} s (intento ${state.attempts})…`);
  state.reconnectTimer = setTimeout(connect, delay);
}

// ---------- operaciones con confirmación (ack) y timeout ----------
function failAllPending(message) {
  state.pending.forEach(({ reject, timer }) => { clearTimeout(timer); reject(new Error(message)); });
  state.pending.clear();
  updatePending();
}

function sendOp(op) {
  if (!isOpen()) return Promise.reject(new Error('Sin conexión con el servidor'));
  const opId = uid();
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(opId);
      updatePending();
      send({ type: 'sync' }); // el servidor manda: pedimos el estado vigente
      reject(new Error(`Sin confirmación en ${ACK_TIMEOUT_MS / 1000} s; se resincronizó el estado`));
    }, ACK_TIMEOUT_MS);
    state.pending.set(opId, { resolve, reject, timer });
  });
  updatePending();
  const dispatch = () => send({ type: 'op', opId, op });
  if ($('latencyChk').checked) setTimeout(dispatch, SIM_LATENCY_MS);
  else dispatch();
  return promise;
}

const run = (op) => sendOp(op).catch((e) => toast(e.message, 'bad'));

// ---------- mensajes del servidor ----------
function handle(msg) {
  switch (msg.type) {
    case 'joined': {
      const reconnect = state.everJoined;
      state.everJoined = true;
      state.attempts = 0;
      state.you = msg.you;
      state.room = msg.room;
      state.board = msg.board;
      state.users = new Map(msg.users.map((u) => [u.id, u]));
      if (!Object.hasOwn(state.board.elements, state.selectedId)) state.selectedId = null;
      $('roomLabel').textContent = `Sala ${msg.room} · ${msg.you.user}`;
      setStatus('online', 'Conectado');
      if (reconnect) toast(`Estado recuperado (v${msg.board.version})`);
      renderAll();
      break;
    }
    case 'state':
      state.board = msg.board;
      if (!Object.hasOwn(state.board.elements, state.selectedId)) state.selectedId = null;
      renderAll();
      break;
    case 'applied': applyChange(msg); break;
    case 'ack': {
      const p = state.pending.get(msg.opId);
      if (p) { clearTimeout(p.timer); state.pending.delete(msg.opId); updatePending(); p.resolve(msg); }
      break;
    }
    case 'rejected': {
      const p = state.pending.get(msg.opId);
      if (p) { clearTimeout(p.timer); state.pending.delete(msg.opId); updatePending(); p.reject(new Error(msg.error.message)); }
      break;
    }
    case 'user-joined': state.users.set(msg.user.id, msg.user); renderUsers(); toast(`${msg.user.user} se unió`); break;
    case 'user-left': {
      const u = state.users.get(msg.id);
      state.users.delete(msg.id); state.cursors.delete(msg.id);
      renderUsers(); invalidate();
      if (u) toast(`${u.user} salió`);
      break;
    }
    case 'cursor': state.cursors.set(msg.id, { ...msg, seen: Date.now() }); invalidate(); break;
    case 'error':
      if (!state.you && ['INVALID_ROOM', 'INVALID_USER'].includes(msg.error.code)) backToJoin(msg.error.message);
      else toast(msg.error.message, 'bad');
      break;
    default: break;
  }
}

function applyChange({ entry, change }) {
  const b = state.board;
  if (entry.seq <= b.version) return;                 // duplicado
  if (entry.seq !== b.version + 1) { send({ type: 'sync' }); return; } // hueco -> resincronizar
  let { elements, order } = b;
  if (change.kind === 'upsert') {
    const { element } = change;
    const existed = Object.hasOwn(elements, element.id);
    elements = { ...elements, [element.id]: element };
    if (!existed) order = [...order, element.id];
  } else if (change.kind === 'remove') {
    elements = Object.fromEntries(Object.entries(elements).filter(([k]) => k !== change.id));
    order = order.filter((id) => id !== change.id);
  } else if (change.kind === 'clear') {
    elements = {}; order = [];
  }
  state.board = { version: entry.seq, elements, order, history: [...b.history, entry].slice(-200) };
  if (!Object.hasOwn(elements, state.selectedId)) state.selectedId = null;

  if (entry.conflict) {
    const me = state.you?.user;
    if (entry.conflict.overwrittenUser === me)
      toast(`⚠ Conflicto: ${entry.user} modificó el mismo elemento y su cambio quedó como estado final.`, 'warn');
    else if (entry.user === me)
      toast(`⚠ Conflicto: tu cambio se aceptó y sobrescribió el de ${entry.conflict.overwrittenUser} (última modificación aceptada).`, 'warn');
  }
  renderAll();
}

// ---------- geometría ----------
const effective = (e) => {
  const pv = state.previews.get(e.id);
  if (pv) return { ...e, x: pv.x, y: pv.y };
  if (state.drag && state.drag.id === e.id) return { ...e, x: state.drag.origX + state.drag.dx, y: state.drag.origY + state.drag.dy };
  return e;
};

function bbox(e) {
  if (e.type === 'stroke') {
    const xs = e.points.map((p) => p[0]), ys = e.points.map((p) => p[1]);
    const pad = e.size / 2 + 4;
    const minX = Math.min(...xs), minY = Math.min(...ys);
    return { x: e.x + minX - pad, y: e.y + minY - pad, w: Math.max(...xs) - minX + pad * 2, h: Math.max(...ys) - minY + pad * 2 };
  }
  return { x: e.x, y: e.y, w: e.w, h: e.h };
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function hits(e, p) {
  if (e.type === 'stroke') {
    const tol = e.size / 2 + 6;
    if (e.points.length === 1) return Math.hypot(p.x - (e.x + e.points[0][0]), p.y - (e.y + e.points[0][1])) <= tol;
    return e.points.some((pt, i) => i > 0 &&
      distToSegment(p.x, p.y, e.x + e.points[i - 1][0], e.y + e.points[i - 1][1], e.x + pt[0], e.y + pt[1]) <= tol);
  }
  if (e.type === 'ellipse') {
    const rx = e.w / 2, ry = e.h / 2;
    return ((p.x - (e.x + rx)) / rx) ** 2 + ((p.y - (e.y + ry)) / ry) ** 2 <= 1;
  }
  return p.x >= e.x && p.x <= e.x + e.w && p.y >= e.y && p.y <= e.y + e.h;
}

function hitTest(p) {
  for (let i = state.board.order.length - 1; i >= 0; i--) {
    const e = state.board.elements[state.board.order[i]];
    if (e && hits(effective(e), p)) return e;
  }
  return null;
}

// ---------- dibujo ----------
function wrapText(text, maxWidth) {
  const lines = [];
  String(text).split('\n').forEach((paragraph) => {
    let line = '';
    paragraph.split(' ').forEach((word) => {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = word; } else line = test;
    });
    lines.push(line);
  });
  return lines;
}

function drawElement(e, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = e.color;
  ctx.fillStyle = e.color;
  if (e.type === 'stroke') {
    ctx.lineWidth = e.size; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (e.points.length === 1) {
      ctx.beginPath(); ctx.arc(e.x + e.points[0][0], e.y + e.points[0][1], e.size / 2, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.beginPath();
      e.points.forEach(([px, py], i) => (i ? ctx.lineTo(e.x + px, e.y + py) : ctx.moveTo(e.x + px, e.y + py)));
      ctx.stroke();
    }
  } else if (e.type === 'rect') {
    ctx.lineWidth = 3; ctx.fillStyle = `${e.color}22`;
    ctx.fillRect(e.x, e.y, e.w, e.h); ctx.strokeRect(e.x, e.y, e.w, e.h);
  } else if (e.type === 'ellipse') {
    ctx.lineWidth = 3; ctx.fillStyle = `${e.color}22`;
    ctx.beginPath(); ctx.ellipse(e.x + e.w / 2, e.y + e.h / 2, e.w / 2, e.h / 2, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  } else if (e.type === 'note') {
    ctx.fillStyle = `${e.color}33`; ctx.lineWidth = 2;
    ctx.fillRect(e.x, e.y, e.w, e.h); ctx.strokeRect(e.x, e.y, e.w, e.h);
    ctx.fillStyle = '#111827'; ctx.font = '16px system-ui, sans-serif'; ctx.textBaseline = 'top';
    ctx.beginPath(); ctx.rect(e.x, e.y, e.w, e.h); ctx.clip();
    wrapText(e.text, e.w - 16).forEach((line, i) => ctx.fillText(line, e.x + 8, e.y + 8 + i * 20));
  }
  ctx.restore();
}

function drawCursor(c) {
  ctx.save();
  ctx.fillStyle = c.color;
  ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(c.x + 4, c.y + 18); ctx.lineTo(c.x + 10, c.y + 12); ctx.closePath(); ctx.fill();
  ctx.font = '13px system-ui, sans-serif'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(c.user).width + 10;
  ctx.fillRect(c.x + 12, c.y + 10, w, 20);
  ctx.fillStyle = '#fff'; ctx.fillText(c.user, c.x + 17, c.y + 20);
  ctx.restore();
}

function render() {
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  state.board.order.forEach((id) => {
    const e = state.board.elements[id];
    if (e) drawElement(effective(e), state.previews.has(id) ? 0.7 : 1);
  });
  if (state.draft) drawElement(state.draft, 0.7);
  const sel = state.selectedId && state.board.elements[state.selectedId];
  if (sel) {
    const b = bbox(effective(sel));
    ctx.save(); ctx.setLineDash([6, 4]); ctx.strokeStyle = '#111827'; ctx.lineWidth = 1.5;
    ctx.strokeRect(b.x - 4, b.y - 4, b.w + 8, b.h + 8); ctx.restore();
  }
  const now = Date.now();
  state.cursors.forEach((c, id) => { if (now - c.seen > 8000) state.cursors.delete(id); else drawCursor(c); });
}

(function loop() {
  if (state.dirty) { state.dirty = false; render(); }
  requestAnimationFrame(loop);
})();
setInterval(invalidate, 1000); // para que expiren cursores inactivos

// ---------- paneles ----------
const OP_TEXT = { add: 'agregó', update: 'editó', move: 'movió', delete: 'eliminó', clear: 'limpió el lienzo' };

function renderUsers() {
  const ul = $('usersList');
  ul.replaceChildren(...[...state.users.values()].map((u) => {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'dot'; dot.style.background = u.color;
    li.append(dot, document.createTextNode(u.id === state.you?.id ? `${u.user} (tú)` : u.user));
    return li;
  }));
}

function renderHistory() {
  const ul = $('historyList');
  ul.replaceChildren(...state.board.history.slice(-40).reverse().map((h) => {
    const li = document.createElement('li');
    if (h.conflict) li.className = 'conflict';
    const time = new Date(h.ts).toLocaleTimeString();
    const target = h.elementId ? ` ${h.elementId.slice(0, 6)}` : '';
    li.textContent = `#${h.seq} ${h.user} ${OP_TEXT[h.opType] ?? h.opType}${target} · ${time}${h.conflict ? ' ⚠ conflicto' : ''}`;
    return li;
  }));
}

function updateSelectionUI() {
  const el = state.selectedId && state.board.elements[state.selectedId];
  $('applyColorBtn').disabled = !el;
  $('deleteBtn').disabled = !el;
  $('editTextBtn').disabled = !(el && el.type === 'note');
}

function renderAll() { updateVersion(); renderUsers(); renderHistory(); updateSelectionUI(); invalidate(); }

// ---------- interacción con el lienzo ----------
const toCanvas = (e) => {
  const r = canvas.getBoundingClientRect();
  return { x: ((e.clientX - r.left) * W) / r.width, y: ((e.clientY - r.top) * H) / r.height };
};
const round1 = (n) => Math.round(n * 10) / 10;

canvas.addEventListener('pointerdown', (e) => {
  if (!isOpen()) return toast('Sin conexión: espera a que se reconecte', 'bad');
  canvas.setPointerCapture(e.pointerId);
  const p = toCanvas(e);
  const { tool, color, size } = state;
  if (tool === 'pen') {
    state.draft = { type: 'stroke', x: p.x, y: p.y, points: [[0, 0]], color, size };
  } else if (tool === 'rect' || tool === 'ellipse') {
    state.draft = { type: tool, x0: p.x, y0: p.y, x: p.x, y: p.y, w: 0, h: 0, color };
  } else if (tool === 'note') {
    const text = prompt('Texto de la nota (máx. 200 caracteres):');
    if (text && text.trim()) {
      run({ type: 'add', element: { id: uid(), type: 'note', x: round1(p.x), y: round1(p.y), w: 200, h: 120, text: text.trim().slice(0, 200), color } });
    }
  } else {
    const hit = hitTest(p);
    state.selectedId = hit ? hit.id : null;
    if (hit) state.drag = { id: hit.id, sx: p.x, sy: p.y, origX: hit.x, origY: hit.y, dx: 0, dy: 0, baseVersion: hit.version };
    updateSelectionUI();
  }
  invalidate();
});

canvas.addEventListener('pointermove', (e) => {
  const p = toCanvas(e);
  const now = performance.now();
  if (now - state.lastCursorSent > CURSOR_EVERY_MS) {
    state.lastCursorSent = now;
    send({ type: 'cursor', x: round1(p.x), y: round1(p.y) });
  }
  const d = state.draft;
  if (d && d.type === 'stroke') {
    const last = d.points[d.points.length - 1];
    const rx = round1(p.x - d.x), ry = round1(p.y - d.y);
    if (Math.hypot(rx - last[0], ry - last[1]) > 2 && d.points.length < MAX_POINTS) d.points.push([rx, ry]);
  } else if (d) {
    d.x = Math.min(d.x0, p.x); d.y = Math.min(d.y0, p.y);
    d.w = Math.abs(p.x - d.x0); d.h = Math.abs(p.y - d.y0);
  } else if (state.drag) {
    state.drag.dx = p.x - state.drag.sx; state.drag.dy = p.y - state.drag.sy;
  }
  if (d || state.drag) invalidate();
});

function finishPointer() {
  const d = state.draft;
  state.draft = null;
  if (d && d.type === 'stroke') {
    run({ type: 'add', element: { id: uid(), type: 'stroke', x: round1(d.x), y: round1(d.y), points: d.points, color: d.color, size: d.size } });
  } else if (d && (d.type === 'rect' || d.type === 'ellipse')) {
    if (d.w >= 4 && d.h >= 4) {
      run({ type: 'add', element: { id: uid(), type: d.type, x: round1(d.x), y: round1(d.y), w: round1(d.w), h: round1(d.h), color: d.color } });
    }
  }
  const g = state.drag;
  state.drag = null;
  if (g && Math.hypot(g.dx, g.dy) > 2) {
    const x = round1(g.origX + g.dx), y = round1(g.origY + g.dy);
    state.previews.set(g.id, { x, y }); // vista previa mientras se espera la confirmación
    sendOp({ type: 'move', id: g.id, x, y, baseVersion: g.baseVersion })
      .catch((err) => toast(err.message, 'bad'))
      .finally(() => { state.previews.delete(g.id); invalidate(); });
  }
  invalidate();
}
canvas.addEventListener('pointerup', finishPointer);
canvas.addEventListener('pointercancel', finishPointer);

// ---------- botones ----------
document.querySelectorAll('.tool').forEach((btn) =>
  btn.addEventListener('click', () => {
    state.tool = btn.dataset.tool;
    document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b === btn));
    canvas.style.cursor = state.tool === 'select' ? 'default' : 'crosshair';
  }));
$('colorInput').addEventListener('input', (e) => { state.color = e.target.value; });
$('sizeSelect').addEventListener('change', (e) => { state.size = Number(e.target.value); });

$('applyColorBtn').addEventListener('click', () => {
  const el = state.board.elements[state.selectedId];
  if (el) run({ type: 'update', id: el.id, patch: { color: state.color }, baseVersion: el.version });
});
$('editTextBtn').addEventListener('click', () => {
  const el = state.board.elements[state.selectedId];
  if (!el || el.type !== 'note') return;
  const text = prompt('Editar texto de la nota:', el.text);
  if (text !== null) run({ type: 'update', id: el.id, patch: { text: text.slice(0, 200) }, baseVersion: el.version });
});
$('deleteBtn').addEventListener('click', () => {
  const el = state.board.elements[state.selectedId];
  if (el) run({ type: 'delete', id: el.id, baseVersion: el.version });
});
$('clearBtn').addEventListener('click', () => {
  if (confirm('¿Borrar todo el lienzo para todos los participantes?')) run({ type: 'clear' });
});
$('dropBtn').addEventListener('click', () => { if (isOpen()) state.ws.close(); });
$('copyLinkBtn').addEventListener('click', () => {
  const url = `${location.origin}/?room=${encodeURIComponent(state.room ?? '')}`;
  navigator.clipboard?.writeText(url).then(() => toast('Enlace copiado'), () => toast(url));
});

// ---------- ingreso ----------
const randomRoom = () => `SALA-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

function showJoinError(text) { $('joinError').textContent = text; $('joinError').hidden = !text; }

function backToJoin(message) {
  state.shouldReconnect = false;
  clearTimeout(state.reconnectTimer);
  state.ws?.close();
  state.you = null;
  $('app').hidden = true;
  $('joinScreen').hidden = false;
  showJoinError(message);
}

$('newRoomBtn').addEventListener('click', () => { $('roomInput').value = randomRoom(); $('userInput').focus(); });
$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const room = $('roomInput').value.trim().toUpperCase();
  const user = $('userInput').value.trim();
  if (!room || !user) return;
  try { sessionStorage.setItem('syncboard:user', user); } catch { /* opcional */ }
  Object.assign(state, { room, user, shouldReconnect: true, attempts: 0, everJoined: false });
  showJoinError('');
  $('joinScreen').hidden = true;
  $('app').hidden = false;
  connect();
});

(function prefill() {
  const q = new URLSearchParams(location.search).get('room');
  if (q) $('roomInput').value = q.slice(0, 20);
  try { $('userInput').value = sessionStorage.getItem('syncboard:user') ?? ''; } catch { /* opcional */ }
})();
