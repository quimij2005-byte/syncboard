// Núcleo funcional: reductor de métricas (se usa con scan de RxJS).
export const initialMetrics = () => ({ accepted: 0, rejected: 0, conflicts: 0, byType: {} });

export const reduceMetrics = (m, { result }) => {
  if (!result.ok) return { ...m, rejected: m.rejected + 1 };
  const { opType, conflict } = result.value.entry;
  return {
    ...m,
    accepted: m.accepted + 1,
    conflicts: m.conflicts + (conflict ? 1 : 0),
    byType: { ...m.byType, [opType]: (m.byType[opType] ?? 0) + 1 },
  };
};
