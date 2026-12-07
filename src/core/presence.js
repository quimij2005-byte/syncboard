// Núcleo funcional: reglas de presencia (colores y nombres únicos por sala).
export const PALETTE = Object.freeze(['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d']);

export const pickUserColor = (used) =>
  PALETTE.find((c) => !used.includes(c)) ?? PALETTE[used.length % PALETTE.length];

export const uniqueName = (name, taken) => {
  if (!taken.includes(name)) return name;
  const candidates = Array.from({ length: 99 }, (_, i) => `${name} (${i + 2})`);
  return candidates.find((c) => !taken.includes(c)) ?? `${name} (${taken.length + 2})`;
};
