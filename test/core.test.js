import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyBoard, applyOperation } from '../src/core/board.js';
import { applyRoomOperation, getBoard } from '../src/core/rooms.js';
import { validateRoomCode, validateUsername, validateElement, LIMITS } from '../src/core/validation.js';
import { parseClientMessage } from '../src/core/protocol.js';
import { pickUserColor, uniqueName, PALETTE } from '../src/core/presence.js';
import { initialMetrics, reduceMetrics } from '../src/core/metrics.js';
import { ok, err, chain } from '../src/core/result.js';

const must = (r) => {
  assert.ok(r.ok, `se esperaba ok, llegó: ${JSON.stringify(r.error)}`);
  return r.value;
};
const apply = (board, op, user = 'ana', ts = 1000) => must(applyOperation(board, op, { user, ts })).board;
const rect = (id = 'rect-0001', extra = {}) => ({ id, type: 'rect', x: 10, y: 20, w: 100, h: 50, color: '#2563eb', ...extra });
const add = (element) => ({ type: 'add', element });

test('código de sala: normaliza y rechaza valores peligrosos', () => {
  assert.equal(must(validateRoomCode(' sala-1 ')), 'SALA-1');
  for (const bad of ['ab', '__proto__', 'sala 1', '', null, 'a'.repeat(21)]) {
    assert.equal(validateRoomCode(bad).ok, false, `debía rechazar ${bad}`);
  }
});

test('nombre de usuario: limpia espacios y rechaza < >', () => {
  assert.equal(must(validateUsername('  Ana   Pérez ')), 'Ana Pérez');
  assert.equal(validateUsername('<script>').ok, false);
  assert.equal(validateUsername('').ok, false);
});

test('add: crea elemento versionado, estado nuevo e inmutable', () => {
  const before = emptyBoard();
  const snapshot = JSON.stringify(before);
  const { board, entry, change } = must(applyOperation(before, add(rect()), { user: 'ana', ts: 5 }));
  assert.equal(JSON.stringify(before), snapshot, 'el estado original no debe mutar');
  assert.equal(board.version, 1);
  assert.equal(board.elements['rect-0001'].version, 1);
  assert.equal(board.elements['rect-0001'].createdBy, 'ana');
  assert.deepEqual(board.order, ['rect-0001']);
  assert.equal(entry.seq, 1);
  assert.equal(change.kind, 'upsert');
  assert.ok(Object.isFrozen(board) && Object.isFrozen(board.elements));
});

test('add: valida elementos (color, tipo, puntos, tamaño)', () => {
  const codes = (el) => applyOperation(emptyBoard(), add(el), { user: 'a', ts: 1 }).error?.code;
  assert.equal(codes(rect('rect-0001', { color: 'rojo' })), 'INVALID_COLOR');
  assert.equal(codes({ ...rect(), type: 'triangulo' }), 'INVALID_TYPE');
  assert.equal(codes(rect('x')), 'INVALID_ID');
  assert.equal(codes(rect('rect-0001', { w: -5 })), 'INVALID_SIZE');
  const manyPoints = { id: 'strk-0001', type: 'stroke', x: 0, y: 0, color: '#000000', size: 3, points: Array.from({ length: LIMITS.MAX_POINTS + 1 }, () => [0, 0]) };
  assert.equal(codes(manyPoints), 'INVALID_POINTS');
  assert.equal(codes(rect('rect-0001', { x: Infinity })), 'INVALID_POSITION');
});

test('validateElement descarta campos desconocidos (whitelist)', () => {
  const clean = must(validateElement({ ...rect(), hack: 'x', __proto__: { a: 1 } }));
  assert.equal('hack' in clean, false);
});

test('add: id duplicado se rechaza con error explícito', () => {
  const b = apply(emptyBoard(), add(rect()));
  assert.equal(applyOperation(b, add(rect()), { user: 'b', ts: 2 }).error.code, 'DUPLICATE_ID');
});

test('update: edita nota y sube versión; rechaza parches que no aplican al tipo', () => {
  const note = { id: 'note-0001', type: 'note', x: 0, y: 0, w: 200, h: 120, text: 'hola', color: '#16a34a' };
  let b = apply(emptyBoard(), add(note));
  b = apply(b, { type: 'update', id: 'note-0001', patch: { text: 'adiós' } }, 'beto', 2000);
  assert.equal(b.elements['note-0001'].text, 'adiós');
  assert.equal(b.elements['note-0001'].version, 2);
  assert.equal(b.elements['note-0001'].updatedBy, 'beto');
  const b2 = apply(emptyBoard(), add(rect()));
  assert.equal(applyOperation(b2, { type: 'update', id: 'rect-0001', patch: { text: 'x' } }, { user: 'a', ts: 1 }).error.code, 'PATCH_NOT_ALLOWED');
});

test('update: campos fuera de la whitelist se rechazan', () => {
  const b = apply(emptyBoard(), add(rect()));
  const r = applyOperation(b, { type: 'update', id: 'rect-0001', patch: { version: 99 } }, { user: 'a', ts: 1 });
  assert.equal(r.error.code, 'INVALID_PATCH');
});

test('move: cambia posición absoluta', () => {
  let b = apply(emptyBoard(), add(rect()));
  b = apply(b, { type: 'move', id: 'rect-0001', x: 300, y: 400 });
  assert.deepEqual([b.elements['rect-0001'].x, b.elements['rect-0001'].y], [300, 400]);
});

test('delete: elimina y luego operar sobre él da ELEMENT_NOT_FOUND', () => {
  let b = apply(emptyBoard(), add(rect()));
  b = apply(b, { type: 'delete', id: 'rect-0001' });
  assert.deepEqual(b.order, []);
  assert.equal(Object.keys(b.elements).length, 0);
  const r = applyOperation(b, { type: 'move', id: 'rect-0001', x: 1, y: 1 }, { user: 'a', ts: 1 });
  assert.equal(r.error.code, 'ELEMENT_NOT_FOUND');
});

test('seguridad: ids como "constructor" no se confunden con propiedades heredadas', () => {
  const r = applyOperation(emptyBoard(), { type: 'move', id: 'constructor', x: 1, y: 1 }, { user: 'a', ts: 1 });
  assert.equal(r.error.code, 'ELEMENT_NOT_FOUND');
  const b = apply(emptyBoard(), add(rect('constructor')));
  assert.equal(b.order[0], 'constructor');
});

test('clear: vacía el lienzo', () => {
  let b = apply(emptyBoard(), add(rect()));
  b = apply(b, { type: 'clear' });
  assert.deepEqual(b.order, []);
  assert.equal(b.version, 2);
});

test('conflicto: dos usuarios mueven el mismo elemento -> gana la última aceptada y se reporta', () => {
  let b = apply(emptyBoard(), add(rect()), 'ana');            // v1
  const seen = b.elements['rect-0001'].version;               // ambos ven v1
  b = apply(b, { type: 'move', id: 'rect-0001', x: 111, y: 111, baseVersion: seen }, 'beto'); // v2 sin conflicto
  const r = must(applyOperation(b, { type: 'move', id: 'rect-0001', x: 222, y: 222, baseVersion: seen }, { user: 'ana', ts: 9 }));
  assert.equal(r.entry.conflict.overwrittenUser, 'beto');
  assert.equal(r.entry.conflict.policy, 'last-accepted-wins');
  assert.equal(r.board.elements['rect-0001'].x, 222, 'el estado final es el de la última operación aceptada');
  assert.equal(r.board.elements['rect-0001'].version, 3);
});

test('no hay conflicto si el mismo usuario actúa con versión vieja propia', () => {
  let b = apply(emptyBoard(), add(rect()), 'ana');
  b = apply(b, { type: 'move', id: 'rect-0001', x: 5, y: 5, baseVersion: 1 }, 'ana');
  const r = must(applyOperation(b, { type: 'move', id: 'rect-0001', x: 6, y: 6, baseVersion: 1 }, { user: 'ana', ts: 3 }));
  assert.equal(r.entry.conflict, null);
});

test('historial: registra quién y cuándo, y se acota a MAX_HISTORY', () => {
  let b = apply(emptyBoard(), add(rect()), 'ana', 111);
  assert.deepEqual([b.history[0].user, b.history[0].ts, b.history[0].opType], ['ana', 111, 'add']);
  for (let i = 0; i < LIMITS.MAX_HISTORY + 5; i++) b = apply(b, { type: 'move', id: 'rect-0001', x: i, y: i }, 'beto', 200 + i);
  assert.equal(b.history.length, LIMITS.MAX_HISTORY);
  assert.equal(b.history.at(-1).seq, b.version);
});

test('salas: aislamiento entre salas y estado intacto ante errores', () => {
  let rooms = {};
  ({ rooms } = applyRoomOperation(rooms, { room: 'SALA-A', op: add(rect()), user: 'ana', ts: 1 }));
  assert.equal(getBoard(rooms, 'SALA-A').order.length, 1);
  assert.equal(getBoard(rooms, 'SALA-B').order.length, 0);
  const bad = applyRoomOperation(rooms, { room: 'SALA-A', op: { type: 'boom' }, user: 'ana', ts: 2 });
  assert.equal(bad.rooms, rooms, 'ante error se devuelve el mismo estado');
  assert.equal(bad.result.ok, false);
});

test('protocolo: parseo de mensajes del cliente', () => {
  assert.equal(parseClientMessage('{no json').error.code, 'BAD_JSON');
  assert.equal(parseClientMessage(Buffer.from('x')).error.code, 'BAD_FRAME');
  assert.equal(parseClientMessage('x'.repeat(LIMITS.MAX_MESSAGE + 1)).error.code, 'TOO_LARGE');
  assert.equal(parseClientMessage('{"type":"hack"}').error.code, 'UNKNOWN_MESSAGE');
  assert.deepEqual(must(parseClientMessage('{"type":"join","room":"sala-1","user":" Ana "}')), { type: 'join', room: 'SALA-1', user: 'Ana' });
  assert.equal(parseClientMessage('{"type":"cursor","x":"a","y":2}').error.code, 'INVALID_CURSOR');
  assert.equal(parseClientMessage('{"type":"op","op":{}}').error.code, 'INVALID_OP_ID');
  assert.equal(must(parseClientMessage('{"type":"op","opId":"abc-1","op":{"type":"clear"}}')).opId, 'abc-1');
});

test('presencia: colores y nombres únicos', () => {
  assert.equal(pickUserColor([]), PALETTE[0]);
  assert.equal(pickUserColor([PALETTE[0]]), PALETTE[1]);
  assert.equal(uniqueName('Ana', []), 'Ana');
  assert.equal(uniqueName('Ana', ['Ana']), 'Ana (2)');
  assert.equal(uniqueName('Ana', ['Ana', 'Ana (2)']), 'Ana (3)');
});

test('métricas: reductor puro (aceptadas, rechazadas, conflictos)', () => {
  const b0 = emptyBoard();
  const good = applyOperation(b0, add(rect()), { user: 'a', ts: 1 });
  const bad = applyOperation(b0, { type: 'x' }, { user: 'a', ts: 1 });
  const m = [good, bad, good].map((result) => ({ result })).reduce(reduceMetrics, initialMetrics());
  assert.deepEqual([m.accepted, m.rejected, m.conflicts, m.byType.add], [2, 1, 0, 2]);
});

test('composición: chain se detiene en el primer error', () => {
  const calls = [];
  const f = chain((x) => (calls.push('a'), ok(x + 1)), () => err('E', 'falló'), (x) => (calls.push('c'), ok(x)));
  assert.equal(f(1).error.code, 'E');
  assert.deepEqual(calls, ['a']);
});
