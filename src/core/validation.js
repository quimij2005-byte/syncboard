// Núcleo funcional: validación y normalización (whitelist) de mensajes del dominio.
import { ok, err, chain, check } from './result.js';

export const LIMITS = Object.freeze({
  COORD: 10000,
  MAX_POINTS: 2000,
  MAX_TEXT: 200,
  MAX_SIZE: 5000,
  MAX_ELEMENTS: 2000,
  MAX_HISTORY: 200,
  MAX_MESSAGE: 200000,
});

// Deben empezar con letra/dígito: así "__proto__" no es un código/id válido.
const ROOM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,39}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const inCoord = (v) => isNum(v) && Math.abs(v) <= LIMITS.COORD;
const inRange = (v, min, max) => isNum(v) && v >= min && v <= max;

export const validateRoomCode = (code) =>
  typeof code === 'string' && ROOM_RE.test(code.trim())
    ? ok(code.trim().toUpperCase())
    : err('INVALID_ROOM', 'El código de sala debe tener 3-20 caracteres (letras, números, - o _).');

export const validateUsername = (name) => {
  if (typeof name !== 'string') return err('INVALID_USER', 'Nombre de usuario inválido.');
  const clean = name.replace(/\s+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  const bad = clean.length < 1 || clean.length > 20 || /[\u0000-\u001f<>]/.test(clean);
  return bad ? err('INVALID_USER', 'El nombre debe tener 1-20 caracteres y sin < >.') : ok(clean);
};

// ---------- Elementos ----------
const base = (e) => ({ id: e.id, type: e.type, x: e.x, y: e.y, color: e.color });
const boxOk = (min, max) => (e) => inRange(e.w, min, max) && inRange(e.h, min, max);

const elementByType = {
  stroke: chain(
    check(
      (e) =>
        Array.isArray(e.points) &&
        e.points.length >= 1 &&
        e.points.length <= LIMITS.MAX_POINTS &&
        e.points.every((p) => Array.isArray(p) && p.length === 2 && inCoord(p[0]) && inCoord(p[1])),
      'INVALID_POINTS',
      `Un trazo debe tener entre 1 y ${LIMITS.MAX_POINTS} puntos válidos.`,
    ),
    check((e) => inRange(e.size, 1, 40), 'INVALID_SIZE', 'Grosor de trazo inválido (1-40).'),
    (e) => ok({ ...base(e), points: e.points.map(([a, b]) => [a, b]), size: e.size }),
  ),
  rect: chain(
    check(boxOk(1, LIMITS.MAX_SIZE), 'INVALID_SIZE', 'Ancho/alto inválidos.'),
    (e) => ok({ ...base(e), w: e.w, h: e.h }),
  ),
  ellipse: chain(
    check(boxOk(1, LIMITS.MAX_SIZE), 'INVALID_SIZE', 'Ancho/alto inválidos.'),
    (e) => ok({ ...base(e), w: e.w, h: e.h }),
  ),
  note: chain(
    check(boxOk(20, 1000), 'INVALID_SIZE', 'Tamaño de nota inválido (20-1000).'),
    check(
      (e) => typeof e.text === 'string' && e.text.length <= LIMITS.MAX_TEXT,
      'INVALID_TEXT',
      `Texto inválido (máx. ${LIMITS.MAX_TEXT} caracteres).`,
    ),
    (e) => ok({ ...base(e), w: e.w, h: e.h, text: e.text }),
  ),
};

export const validateElement = chain(
  check(isObj, 'INVALID_ELEMENT', 'El elemento debe ser un objeto.'),
  check((e) => typeof e.id === 'string' && ID_RE.test(e.id), 'INVALID_ID', 'Id de elemento inválido.'),
  check((e) => Object.hasOwn(elementByType, e.type), 'INVALID_TYPE', 'Tipo de elemento desconocido.'),
  check((e) => inCoord(e.x) && inCoord(e.y), 'INVALID_POSITION', 'Posición fuera de rango.'),
  check((e) => typeof e.color === 'string' && COLOR_RE.test(e.color), 'INVALID_COLOR', 'Color inválido (#rrggbb).'),
  (e) => elementByType[e.type](e),
);

// ---------- Parches ----------
const patchRules = {
  text: (v) => typeof v === 'string' && v.length <= LIMITS.MAX_TEXT,
  color: (v) => typeof v === 'string' && COLOR_RE.test(v),
  w: (v) => inRange(v, 1, LIMITS.MAX_SIZE),
  h: (v) => inRange(v, 1, LIMITS.MAX_SIZE),
};

export const validatePatch = (patch) => {
  if (!isObj(patch)) return err('INVALID_PATCH', 'El parche debe ser un objeto.');
  const keys = Object.keys(patch);
  if (keys.length === 0) return err('INVALID_PATCH', 'El parche está vacío.');
  const bad = keys.find((k) => !Object.hasOwn(patchRules, k) || !patchRules[k](patch[k]));
  return bad === undefined
    ? ok(Object.fromEntries(keys.map((k) => [k, patch[k]])))
    : err('INVALID_PATCH', `Campo no permitido o inválido: ${String(bad).slice(0, 30)}`);
};

// ---------- Operaciones ----------
const idOk = check((o) => typeof o.id === 'string' && ID_RE.test(o.id), 'INVALID_ID', 'Id de elemento inválido.');
const baseVersionOk = check(
  (o) => o.baseVersion === undefined || (Number.isInteger(o.baseVersion) && o.baseVersion >= 0),
  'INVALID_BASE_VERSION',
  'baseVersion inválida.',
);

const operationByType = {
  add: (o) => {
    const r = validateElement(o.element);
    return r.ok ? ok({ type: 'add', element: r.value }) : r;
  },
  update: chain(idOk, baseVersionOk, (o) => {
    const r = validatePatch(o.patch);
    return r.ok ? ok({ type: 'update', id: o.id, patch: r.value, baseVersion: o.baseVersion }) : r;
  }),
  move: chain(
    idOk,
    baseVersionOk,
    check((o) => inCoord(o.x) && inCoord(o.y), 'INVALID_POSITION', 'Posición fuera de rango.'),
    (o) => ok({ type: 'move', id: o.id, x: o.x, y: o.y, baseVersion: o.baseVersion }),
  ),
  delete: chain(idOk, baseVersionOk, (o) => ok({ type: 'delete', id: o.id, baseVersion: o.baseVersion })),
  clear: () => ok({ type: 'clear' }),
};

export const validateOperation = chain(
  check(isObj, 'INVALID_OPERATION', 'La operación debe ser un objeto.'),
  check((o) => typeof o.type === 'string' && Object.hasOwn(operationByType, o.type), 'UNKNOWN_OPERATION', 'Operación desconocida.'),
  (o) => operationByType[o.type](o),
);
