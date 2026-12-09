# SyncBoard · Lienzo colaborativo en tiempo real

Proyecto integrador de **Programación Funcional · Unidad 4**.
Varias personas entran a la misma sala y dibujan/organizan ideas sobre un lienzo viendo los cambios de los demás al instante, sin recargar la página.

**Identidad del proyecto:** pizarra de lluvia de ideas con trazos libres, rectángulos, elipses y notas de texto.

## Integrantes

| Integrante | Aportes principales |
|---|---|
| _[JEREMY SHAIR QUIMI ALAVA]_ |
 _[ANDY WILLIAM RUIZ MERA]_ |

 LINK DE VIDEO DEMOSTRANDO COMO FUNCIONA:
 https://upse-my.sharepoint.com/:v:/g/personal/andy_ruizmera4576_upse_edu_ec/IQDiHP-9lWL-SIutjDqf-MPiAQC1_cYaEdv4nQDhNnb1ju8?nav=eyJyZWZlcnJhbEluZm8iOnsicmVmZXJyYWxBcHAiOiJPbmVEcml2ZUZvckJ1c2luZXNzIiwicmVmZXJyYWxBcHBQbGF0Zm9ybSI6IldlYiIsInJlZmVycmFsTW9kZSI6InZpZXciLCJyZWZlcnJhbFZpZXciOiJNeUZpbGVzTGlua0NvcHkifX0&e=b9S68B
 


## Stack

Node.js · WebSocket (`ws`) · RxJS · JavaScript (ES modules) · Canvas API (frontend sin framework) · Cloudflare Tunnel · `node:test` para las pruebas.
Servidor HTTP con el módulo nativo `node:http` (sin Express) y sin base de datos (el estado vive en memoria mientras el servidor esté activo).

## Instalación y ejecución

Requisitos: Node.js 18 o superior.

```bash
npm install
npm start          # http://localhost:3000
npm test           # pruebas automatizadas del núcleo funcional
```

Abre `http://localhost:3000`, escribe un código de sala y tu nombre (o pulsa **Crear sala nueva**) y entra. Quien abra la misma dirección con el mismo código de sala verá el mismo lienzo.

### Uso del túnel (prueba remota)

El servidor sirve la interfaz y el WebSocket desde el **mismo origen**, así que solo se necesita una URL pública.

```bash
# Terminal 1
npm start
# Terminal 2
cloudflared tunnel --url http://localhost:3000
```

`cloudflared` imprime una URL `https://….trycloudflare.com`. Esa misma URL se comparte con el resto del equipo (el cliente usa `wss://` automáticamente porque la página llega por HTTPS). El botón **Copiar enlace** de la barra superior copia la URL con el código de sala.
Al terminar las pruebas, se cierra el túnel (detener `cloudflared` en su terminal) y el servidor.

## Cómo usar el lienzo

| Acción | Cómo |
|---|---|
| Dibujar | Herramienta **Lápiz** y arrastrar |
| Figuras | **Rectángulo** o **Elipse** y arrastrar |
| Nota | **Nota** y clic en el lienzo (pide el texto) |
| Mover | **Mover**, clic sobre el elemento y arrastrar |
| Cambiar color | Elegir color → seleccionar elemento → **Aplicar color** |
| Editar texto | Seleccionar una nota → **Editar texto** |
| Eliminar | Seleccionar → **Eliminar** (o **Limpiar lienzo** para todo) |
| Provocar un conflicto | Activar **Simular latencia (3 s)** en dos clientes y mover el mismo elemento |
| Probar la reconexión | Botón **Simular caída** (o apagar la red del dispositivo) |

## Arquitectura (Functional Core, Imperative Shell)

```
Navegadores (public/)         Interfaz, canvas y eventos del usuario
        │  HTTPS / WSS (túnel)
Servidor Node.js (src/server/index.js)     ← PERIFERIA IMPERATIVA
  conexiones ws, salas conectadas, heartbeat, HTTP, logs, señales del SO
        │ eventos
Pipeline RxJS (src/server/pipeline.js)      ← composición reactiva
  parse → filter → map → scan → share → (sync | métricas | presencia)
        │ llamadas a funciones puras
Functional Core (src/core/)                 ← NÚCLEO FUNCIONAL
  validación, reglas del dominio, transformaciones inmutables, Result explícito
```

| Módulo | Responsabilidad | ¿Efectos? |
|---|---|---|
| `src/core/result.js` | `ok`/`err`, `chain`, `check` (composición y orden superior) | No |
| `src/core/validation.js` | Validación y normalización con *whitelist* de elementos, parches y operaciones | No |
| `src/core/board.js` | `applyOperation(estado, op, {user, ts}) → Result<{board, entry, change}>` | No |
| `src/core/rooms.js` | Conjunto de salas aisladas (`applyRoomOperation`) | No |
| `src/core/protocol.js` | Parseo/validación de mensajes entrantes | No |
| `src/core/presence.js`, `metrics.js` | Colores/nombres únicos; reductor de métricas | No |
| `src/server/pipeline.js` | Flujos RxJS y operadores | Solo composición de flujos |
| `src/server/index.js` | WebSocket, HTTP, heartbeat, reloj, logs | **Sí (periferia)** |
| `public/app.js` | Interfaz, canvas, reconexión del cliente | **Sí (periferia)** |

### Qué es asíncrono y qué es síncrono

- **Asíncrono (event loop de Node, sin bloquear):** conexión/desconexión de sockets, recepción de mensajes, lectura de archivos estáticos (`readFile` de `fs/promises`), heartbeat con temporizador, la **espera de confirmación con tiempo límite** en el cliente (`sendOp` espera el `ack` del servidor y falla a los 5 s con resincronización), y la reconexión con *backoff* exponencial.
- **Síncrono (dominio):** todas las transformaciones del núcleo (`applyOperation`, validaciones, reductores). Son funciones puras, rápidas y deterministas: reciben datos y devuelven datos.

### Flujo reactivo (RxJS)

```
inbound$ ─map(parse)─share─┬─ filter(op ∧ unido) ─map(+user,+ts) ─scan(reduceRooms) ─share─ results$ ─┬─► Consumidor 1: sincronización (ack + applied)
                           │                                                                          ├─► Consumidor 2: métricas (scan + bufferTime)
                           │                                                                          └─► estado vigente para joins/reconexiones
                           └─ filter(cursor ∧ unido) ─groupBy(conexión) ─throttleTime(50 ms) ─► presencia
```

- **Operadores:** `map`, `filter`, `scan`, `share`, `groupBy`, `mergeMap`, `throttleTime`, `bufferTime`.
- **Dos consumidores** de `results$`: sincronización y métricas (`GET /metrics` y un resumen cada 5 s en la consola).
- **Ráfagas de presencia:** los cursores pasan por `throttleTime` **por conexión**; las **ediciones nunca se throttlean ni se descartan**, porque viajan por otro flujo (`edits$`).
- **Errores:** el reductor devuelve `INTERNAL` en lugar de lanzar para que el flujo no muera; cada suscripción tiene manejador de `error` y `try/catch`.
- **Liberación de recursos:** todas las suscripciones cuelgan de un `Subscription`; `destroy()` las libera al apagar (`SIGINT`/`SIGTERM`). El grupo de `groupBy` de cada conexión termina con su `duration` cuando ésta se desconecta.

### Estado compartido y política de conflictos

El **servidor es la fuente autoritativa** de cada sala: valida, **ordena** (cada operación aceptada incrementa `version` de la sala → `seq`) y **versiona** cada elemento (`element.version`) antes de informar a todos los clientes.

**Política: última modificación aceptada gana, por elemento.**

- Cada operación sobre un elemento lleva `baseVersion` (la versión que el cliente veía).
- Si `baseVersion < versión vigente` y la versión vigente la hizo **otro usuario**, la operación **se acepta** (gana la última en llegar al servidor) pero se marca como **conflicto** con `overwrittenUser`. Los dos usuarios reciben un aviso y la entrada queda resaltada (⚠) en el historial.
- Operar sobre un elemento ya eliminado devuelve el error explícito `ELEMENT_NOT_FOUND` (la eliminación prevalece).
- Todos los clientes aplican los mismos cambios en el mismo orden (`seq`); si un cliente detecta un hueco en `seq`, pide `sync` y recibe el estado completo. Así todos convergen al mismo estado.

**Justificación:** es simple de explicar y de probar, y suficiente para este alcance (no se exige CRDT/OT). Su costo es que un cambio concurrente puede perderse (por eso se avisa a ambos).

## Protocolo de eventos (JSON por WebSocket, ruta `/ws`)

**Cliente → servidor**

| `type` | Campos | Descripción |
|---|---|---|
| `join` | `room`, `user` | Entrar (o re-entrar tras reconexión) a una sala |
| `op` | `opId`, `op` | Operación de edición (ver abajo) |
| `cursor` | `x`, `y` | Posición del cursor |
| `sync` | — | Pedir el estado completo |
| `ping` | — | Latido de aplicación |

Operaciones (`op.type`): `add {element}`, `update {id, patch, baseVersion}`, `move {id, x, y, baseVersion}`, `delete {id, baseVersion}`, `clear`.
Elementos: `stroke`, `rect`, `ellipse`, `note`. El `user` y la hora (`ts`) **los pone el servidor**, no el cliente.

**Servidor → cliente**

| `type` | Descripción |
|---|---|
| `joined` | `you`, `room`, `board` (estado vigente completo), `users` |
| `applied` | `entry {seq, opType, elementId, user, ts, conflict}` + `change {upsert/remove/clear}` (a toda la sala) |
| `ack` / `rejected` | Confirmación o error explícito para quien envió `opId` |
| `cursor`, `user-joined`, `user-left` | Presencia |
| `state` | Respuesta a `sync` |
| `error` | Mensaje inválido (JSON roto, tipo desconocido, no unido, etc.) |

## Seguridad

- Se **validan en el servidor** todos los mensajes y códigos de sala (`src/core/validation.js`, `protocol.js`): tipos, rangos, longitudes, *whitelist* de campos y colores `#rrggbb`.
- Códigos de sala e ids deben empezar con letra/dígito (evita `__proto__`) y el código usa prefijo interno; se usa `Object.hasOwn` para no confundir ids como `constructor`.
- Límite de tamaño de mensaje (256 KB en `ws` y 200 000 caracteres en el núcleo), máx. 2000 elementos por sala y 2000 puntos por trazo.
- Los textos se dibujan en canvas o con `textContent` (nunca `innerHTML`). Cabeceras `CSP` y `nosniff`. Protección contra *path traversal* en archivos estáticos.
- Heartbeat cada 15 s para cerrar conexiones muertas.
- No hay credenciales ni secretos en el repositorio; usar solo datos ficticios en las pruebas y **cerrar el túnel al terminar**.

## Pruebas

### Automatizadas (núcleo funcional)

`npm test` ejecuta `test/core.test.js` (`node:test`), que cubre: validación de salas, usuarios y elementos; `add/update/move/delete/clear`; inmutabilidad del estado; errores explícitos; **conflicto** (última aceptada gana y se reporta); historial (quién/cuándo y tope); **aislamiento entre salas**; protocolo; presencia; métricas; y composición de `chain`.

### Pruebas colaborativas remotas (completar con los resultados reales)

Servidor ejecutado por: _[integrante]_ · Túnel: Cloudflare Quick Tunnel · Fecha: _[dd/mm/aaaa]_ · Dispositivos: _[ej. laptop de A (Windows) + celular de B (Android, datos móviles)]_

| # | Prueba | Resultado esperado | Resultado obtenido | ✔/✘ |
|---|---|---|---|---|
| 1 | Ambos entran a la misma sala desde dispositivos distintos con el enlace del túnel | Ven al otro en "Conectados" | _[completar]_ | |
| 2 | Edición simultánea (trazos, figuras, notas) | Cambios visibles en ambos sin recargar | _[completar]_ | |
| 3 | Un dispositivo entra a otra sala | No ve los elementos de la primera (aislamiento) | _[completar]_ | |
| 4 | Cursores remotos | Se ve el cursor del otro con su nombre | _[completar]_ | |
| 5 | Conflicto: ambos con *Simular latencia* mueven el mismo elemento | Gana el último aceptado; ambos reciben ⚠ y el historial lo marca | _[completar]_ | |
| 6 | Desconexión y reconexión (Simular caída / apagar Wi‑Fi) | Reconecta solo y recupera el estado vigente | _[completar]_ | |
| 7 | Operación sin confirmación (timeout de 5 s) | Aviso y resincronización | _[completar]_ | |
| 8 | Mensaje inválido / código de sala inválido | El servidor responde error y no se cae | _[completar]_ | |

_Capturas o evidencias:_ _[carpeta `docs/evidencias/` o enlaces]_

## Declaración de uso de IA

> **Borrador: cada integrante debe revisarlo y ajustarlo a lo que realmente hizo.**

Se utilizó Claude (Anthropic) como herramienta de apoyo para aprender RxJS y `ws`, generar el código inicial del servidor, el pipeline, el cliente y las pruebas, y redactar este README. Como equipo **revisamos, ejecutamos y adaptamos** ese código: leímos cada módulo, ejecutamos `npm test`, probamos el servidor localmente y con el túnel desde dispositivos distintos, provocamos conflictos y reconexiones, y corregimos lo que no funcionó. Cada integrante puede explicar las decisiones de diseño (FCIS, política de conflictos, uso de operadores RxJS, manejo de errores y liberación de suscripciones). _[Añadir aquí qué cambió o corrigió cada integrante.]_

## Limitaciones conocidas

- El estado vive en memoria: si el servidor se reinicia, las salas se pierden (permitido por el enunciado).
- Las operaciones de mover se envían al soltar el elemento (no mientras se arrastra) para no saturar el historial.
- No hay autenticación; cualquiera con el código de sala puede entrar.
