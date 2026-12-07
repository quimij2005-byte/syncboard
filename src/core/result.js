// Núcleo funcional: tipo Result explícito (sin excepciones para errores de dominio).
export const ok = (value) => Object.freeze({ ok: true, value });

export const err = (code, message) =>
  Object.freeze({ ok: false, error: Object.freeze({ code, message }) });

// Composición de validaciones/transformaciones: cada paso recibe el valor del anterior
// y devuelve ok(valor) o err(...). Se detiene en el primer error.
export const chain =
  (...steps) =>
  (input) =>
    steps.reduce((acc, step) => (acc.ok ? step(acc.value) : acc), ok(input));

// Función de orden superior: convierte un predicado en un paso de validación.
export const check = (predicate, code, message) => (value) =>
  predicate(value) ? ok(value) : err(code, message);
