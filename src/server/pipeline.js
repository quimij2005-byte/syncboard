// Pipeline reactivo (RxJS). Aquí se COMPONE el flujo de eventos; las reglas de negocio
// viven en src/core (funciones puras). Este módulo no toca la red: recibe eventos por
// `inbound$` y expone flujos derivados que la periferia (index.js) consume.
import { Subject, Subscription, asyncScheduler } from 'rxjs';
import { filter, map, scan, share, groupBy, mergeMap, throttleTime, bufferTime } from 'rxjs';
import { parseClientMessage } from '../core/protocol.js';
import { applyRoomOperation } from '../core/rooms.js';
import { initialMetrics, reduceMetrics } from '../core/metrics.js';
import { err } from '../core/result.js';

const ofType = (type) => filter(({ msg }) => msg.type === type);

// Reductor del estado de todas las salas. Es PURO salvo por el try/catch defensivo:
// si algo inesperado lanzara, devolvemos un error explícito y el flujo NO muere.
const reduceRooms = (acc, ev) => {
  try {
    return { ...applyRoomOperation(acc.rooms, ev), ev };
  } catch (e) {
    console.error('[core] error inesperado', e);
    return { rooms: acc.rooms, result: err('INTERNAL', 'Error interno del servidor.'), ev };
  }
};

export const createPipeline = ({
  now = Date.now,
  scheduler = asyncScheduler,
  presenceThrottleMs = 50,
  metricsWindowMs = 5000,
} = {}) => {
  const subs = new Subscription(); // se libera todo en destroy()

  // Entradas (efectos de la periferia empujan aquí)
  const inbound$ = new Subject(); // { conn, raw }
  const disconnect$ = new Subject(); // connId

  // 1) Parseo/validación: una sola vez, compartido por todos los consumidores.
  const parsed$ = inbound$.pipe(
    map(({ conn, raw }) => ({ conn, parsed: parseClientMessage(raw) })),
    share(),
  );

  const invalid$ = parsed$.pipe(
    filter(({ parsed }) => !parsed.ok),
    map(({ conn, parsed }) => ({ conn, error: parsed.error })),
  );

  const valid$ = parsed$.pipe(
    filter(({ parsed }) => parsed.ok),
    map(({ conn, parsed }) => ({ conn, msg: parsed.value })),
  );

  const joins$ = valid$.pipe(ofType('join'));
  const syncs$ = valid$.pipe(ofType('sync'), filter(({ conn }) => conn.joined));
  const pings$ = valid$.pipe(ofType('ping'));
  const notJoined$ = valid$.pipe(
    filter(({ conn, msg }) => !conn.joined && msg.type !== 'join' && msg.type !== 'ping'),
  );

  // 2) EDICIONES: nunca se throttlean ni se descartan (cada operación confirmada cuenta).
  const edits$ = valid$.pipe(
    ofType('op'),
    filter(({ conn }) => conn.joined),
    map(({ conn, msg }) => ({
      conn,
      opId: msg.opId,
      room: conn.room,
      user: conn.user, // el usuario lo fija el servidor, no el cliente
      op: msg.op,
      ts: now(), // el reloj es un efecto: se inyecta como dato al núcleo
    })),
  );

  // 3) scan = estado autoritativo de todas las salas. share() para ejecutar el reductor
  //    UNA vez y entregar el mismo resultado a todos los consumidores.
  const results$ = edits$.pipe(scan(reduceRooms, { rooms: {} }), share());

  // 4) PRESENCIA: los cursores sí son ráfagas -> throttleTime por conexión.
  //    groupBy + duration: el grupo de una conexión se libera cuando ésta se desconecta.
  const cursors$ = valid$.pipe(
    ofType('cursor'),
    filter(({ conn }) => conn.joined),
    groupBy(({ conn }) => conn.id, {
      duration: (group$) => disconnect$.pipe(filter((id) => id === group$.key)),
    }),
    mergeMap((group$) =>
      group$.pipe(throttleTime(presenceThrottleMs, scheduler, { leading: true, trailing: true })),
    ),
  );

  // 5) Consumidor de MÉTRICAS (segundo consumidor de results$, independiente de la sincronización)
  const metrics$ = results$.pipe(scan(reduceMetrics, initialMetrics()));
  const throughput$ = results$.pipe(
    bufferTime(metricsWindowMs, scheduler),
    filter((batch) => batch.length > 0),
    map((batch) => ({
      ops: batch.length,
      rejected: batch.filter(({ result }) => !result.ok).length,
      conflicts: batch.filter(({ result }) => result.ok && result.value.entry.conflict).length,
      windowMs: metricsWindowMs,
    })),
  );

  // Instantánea del estado vigente (para joins/reconexiones). Esta suscripción interna
  // también mantiene "vivo" el scan (share() reinicia el estado si no hay suscriptores).
  let rooms = {};
  subs.add(results$.subscribe({ next: ({ rooms: next }) => { rooms = next; } }));

  return {
    inbound$, disconnect$,
    invalid$, notJoined$, joins$, syncs$, pings$,
    results$, cursors$, metrics$, throughput$,
    getRooms: () => rooms,
    subs,
    destroy: () => {
      subs.unsubscribe();
      inbound$.complete();
      disconnect$.complete();
    },
  };
};
