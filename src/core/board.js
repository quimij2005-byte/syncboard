// Núcleo funcional: (estado, operación, metadatos) -> Result<{ board, entry, change }>
// Sin red, sin reloj, sin almacenamiento: el reloj (ts) y el usuario llegan como datos.
import { ok, err } from './result.js';
import { LIMITS, validateOperation } from './validation.js';

export const emptyBoard = () =>
  Object.freeze({
    version: 0,
    elements: Object.freeze({}),
    order: Object.freeze([]),
    history: Object.freeze([]),
  });

const PATCHABLE = Object.freeze({
  stroke: ['color'],
  rect: ['color', 'w', 'h'],
  ellipse: ['color', 'w', 'h'],
  note: ['text', 'color', 'w', 'h'],
});

const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

// Política de conflictos: "última modificación aceptada gana" por elemento.
// Hay conflicto cuando el cliente actuó sobre una versión vieja del elemento
// (baseVersion < versión vigente) y la versión vigente la creó OTRO usuario.
const detectConflict = (op, current, user) =>
  op.baseVersion !== undefined && op.baseVersion < current.version && current.updatedBy !== user
    ? Object.freeze({
        elementId: current.id,
        baseVersion: op.baseVersion,
        currentVersion: current.version,
        overwrittenUser: current.updatedBy,
        policy: 'last-accepted-wins',
      })
    : null;

const notFound = () =>
  err('ELEMENT_NOT_FOUND', 'El elemento no existe (¿lo eliminó otro usuario?).');

// Fábrica (orden superior) de handlers que modifican un elemento existente.
const modify = (produce) => (board, op, meta) => {
  if (!Object.hasOwn(board.elements, op.id)) return notFound();
  const current = board.elements[op.id];
  const r = produce(current, op);
  if (!r.ok) return r;
  const element = Object.freeze({
    ...r.value,
    version: current.version + 1,
    updatedBy: meta.user,
    updatedAt: meta.ts,
  });
  return ok({
    elements: { ...board.elements, [op.id]: element },
    order: board.order,
    elementId: op.id,
    change: { kind: 'upsert', element },
    conflict: detectConflict(op, current, meta.user),
  });
};

const handlers = {
  add: (board, op, { user, ts }) => {
    if (Object.hasOwn(board.elements, op.element.id)) return err('DUPLICATE_ID', 'Ya existe un elemento con ese id.');
    if (board.order.length >= LIMITS.MAX_ELEMENTS) return err('ROOM_FULL', 'La sala alcanzó el máximo de elementos.');
    const element = Object.freeze({ ...op.element, version: 1, createdBy: user, updatedBy: user, updatedAt: ts });
    return ok({
      elements: { ...board.elements, [element.id]: element },
      order: [...board.order, element.id],
      elementId: element.id,
      change: { kind: 'upsert', element },
      conflict: null,
    });
  },

  update: modify((current, op) =>
    Object.keys(op.patch).every((k) => PATCHABLE[current.type].includes(k))
      ? ok({ ...current, ...op.patch })
      : err('PATCH_NOT_ALLOWED', `Ese cambio no aplica a un elemento de tipo ${current.type}.`),
  ),

  move: modify((current, op) => ok({ ...current, x: op.x, y: op.y })),

  delete: (board, op, { user }) => {
    if (!Object.hasOwn(board.elements, op.id)) return notFound();
    return ok({
      elements: without(board.elements, op.id),
      order: board.order.filter((id) => id !== op.id),
      elementId: op.id,
      change: { kind: 'remove', id: op.id },
      conflict: detectConflict(op, board.elements[op.id], user),
    });
  },

  clear: (board) =>
    ok({ elements: {}, order: [], elementId: null, change: { kind: 'clear' }, conflict: null }),
};

const commit = (board, r, opType, { user, ts }) => {
  const seq = board.version + 1;
  const entry = Object.freeze({ seq, opType, elementId: r.elementId, user, ts, conflict: r.conflict });
  const next = Object.freeze({
    version: seq,
    elements: Object.freeze(r.elements),
    order: Object.freeze(r.order),
    history: Object.freeze([...board.history, entry].slice(-LIMITS.MAX_HISTORY)),
  });
  return { board: next, entry, change: r.change };
};

export const applyOperation = (board, rawOp, meta) => {
  const validated = validateOperation(rawOp);
  if (!validated.ok) return validated;
  const op = validated.value;
  const result = handlers[op.type](board, op, meta);
  return result.ok ? ok(commit(board, result.value, op.type, meta)) : result;
};
