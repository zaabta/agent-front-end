// Validate actual rendered cell references, not model-reported row counts.
export function missingRowBindings(answer: string, rows: readonly (readonly string[])[]): number[] {
  const lines = answer.split(/\r?\n/).map(line => new Set(line.match(/ICNCELL_[A-Za-z0-9_]+?_END/g) ?? []));
  return rows.flatMap((row, index) => row.length && lines.some(line => row.every(id => line.has(id))) ? [] : [index + 1]);
}
