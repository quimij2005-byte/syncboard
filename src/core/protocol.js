// Núcleo funcional: parseo y validación de mensajes entrantes del cliente.
import { ok, err, chain, check } from './result.js';
import { LIMITS, isObj, validateRoomCode, validateUsername } from './validation.js';

const OP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const parseJson = (raw) => {
  try {
    return ok(JSON.parse(raw));
  } catch {
    return err('BAD_JSON', 'El mensaje no es JSON válido.');
  }
};

const byType = {
  join: (d) => {
    const room = validateRoomCode(d.room);
    if (!room.ok) return room;
    const user = validateUsername(d.user);
    if (!user.ok) return user;
    return ok({ type: 'join', room: room.value, user: user.value });
  },
  op: (d) =>
    typeof d.opId === 'string' && OP_ID_RE.test(d.opId)
      ? ok({ type: 'op', opId: d.opId, op: d.op })
      : err('INVALID_OP_ID', 'opId inválido.'),
  cursor: (d) =>
    Number.isFinite(d.x) && Number.isFinite(d.y) && Math.abs(d.x) <= LIMITS.COORD && Math.abs(d.y) <= LIMITS.COORD
      ? ok({ type: 'cursor', x: d.x, y: d.y })
      : err('INVALID_CURSOR', 'Posición de cursor inválida.'),
  sync: () => ok({ type: 'sync' }),
  ping: () => ok({ type: 'ping' }),
};

export const parseClientMessage = chain(
  check((raw) => typeof raw === 'string', 'BAD_FRAME', 'Solo se aceptan mensajes de texto.'),
  check((raw) => raw.length <= LIMITS.MAX_MESSAGE, 'TOO_LARGE', 'Mensaje demasiado grande.'),
  parseJson,
  check((d) => isObj(d) && typeof d.type === 'string' && Object.hasOwn(byType, d.type), 'UNKNOWN_MESSAGE', 'Tipo de mensaje desconocido.'),
  (d) => byType[d.type](d),
);
