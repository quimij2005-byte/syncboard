// Núcleo funcional: conjunto de salas aisladas. Cada sala es un tablero independiente.
import { emptyBoard, applyOperation } from './board.js';

const keyOf = (room) => `room:${room}`; // prefijo => sin colisiones con propiedades heredadas

export const getBoard = (rooms, room) => rooms[keyOf(room)] ?? emptyBoard();

export const applyRoomOperation = (rooms, { room, op, user, ts }) => {
  const result = applyOperation(getBoard(rooms, room), op, { user, ts });
  return result.ok
    ? { rooms: { ...rooms, [keyOf(room)]: result.value.board }, result }
    : { rooms, result };
};
