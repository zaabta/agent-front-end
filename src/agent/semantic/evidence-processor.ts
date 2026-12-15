/** Local computation only. Callers must authorize inputs and derived outputs.
 * Never send this result to a model without applying the privacy policy.
 */
export type EvidenceRow = Readonly<Record<string, unknown>>;
export type EvidenceInput = { rows: readonly EvidenceRow[]; complete: boolean };
export type EvidenceOperation =
  | { kind: 'coverage' }
  | { kind: 'count' }
  | { kind: 'distinct_count'; field: string }
  | { kind: 'min' | 'max' | 'sum' | 'avg'; field: string }
  | { kind: 'top' | 'bottom'; field: string; limit: number }
  | { kind: 'ranking' | 'extreme_ties'; field: string; direction: 'asc' | 'desc' }
  | { kind: 'filter'; field: string; comparator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq'; threshold: number }
  | { kind: 'ties'; field: string; rowIndex: number }
  | { kind: 'difference' | 'percentage'; from: string; to: string; rowIndex: number }
  | { kind: 'group'; field: string; measure: string };
export type EvidenceOutput =
  | { status: 'ok'; complete: boolean; value?: number; rowIndices?: number[]; groups?: { rowIndices: number[]; sum: number }[]; rowCount?: number }
  | { status: 'unavailable'; reason: 'incomplete' | 'invalid_input' | 'missing_value' | 'empty' | 'zero_baseline' | 'numeric_range' };
const unavailable = (reason: Extract<EvidenceOutput, { status: 'unavailable' }>['reason']): EvidenceOutput => ({ status: 'unavailable', reason });
function cell(row: EvidenceRow, field: string): unknown {
  return Object.prototype.hasOwnProperty.call(row, field) ? row[field] : undefined;
}
function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value))) return undefined;
  const n = Number(value);
  // Keep the existing numeric range contract.
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER && (n !== 0 || !/[1-9]/.test(String(value))) ? n : undefined;
}
// Accumulate the canonical decimal representations without binary addition drift.
// The public result remains a bounded JS number; this is not arbitrary precision output.
function decimalSum(numbers: readonly number[], divisor = 1): number {
  const parts = numbers.map(n => {
    const [mantissa, exponent = '0'] = String(n).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return { coefficient: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
  });
  const scale = Math.max(0, ...parts.map(p => p.scale));
  const total = parts.reduce((sum, p) => sum + p.coefficient * 10n ** BigInt(scale - p.scale), 0n);
  const extra = divisor === 1 ? 0 : 340;
  const quotient = total * 10n ** BigInt(extra) / BigInt(divisor);
  return Number(`${quotient}e-${scale + extra}`);
}
export function processEvidence(input: EvidenceInput, op: EvidenceOperation): EvidenceOutput {
  const { rows, complete } = input;
  if (typeof complete !== 'boolean' || !Array.isArray(rows) || rows.length > 10000 || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) return unavailable('invalid_input');
  const ok = (result: Omit<Extract<EvidenceOutput, { status: 'ok' }>, 'status' | 'complete'>): EvidenceOutput => ({ status: 'ok', complete, ...result });
  const value = (n: number): EvidenceOutput => Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? ok({ value: n }) : unavailable('numeric_range');
  if (op.kind === 'coverage') return ok({ rowCount: rows.length });
  if (!complete) return unavailable('incomplete');
  if (op.kind === 'count') return value(rows.length);
  if (op.kind === 'distinct_count') {
    const keys = new Set<string>();
    for (const row of rows) {
      const key = cell(row, op.field);
      if (key === null) continue; // SQL COUNT(DISTINCT) excludes NULL.
      if (typeof key !== 'string' || /ICN_|ICNCELL_|⟦VALUE:|\[FR_|\[REDACTED/i.test(key)) return unavailable('missing_value');
      keys.add(key);
    }
    return value(keys.size);
  }
  if (!rows.length) return unavailable('empty');
  if (op.kind === 'difference' || op.kind === 'percentage') {
    if (!Number.isInteger(op.rowIndex) || op.rowIndex < 0 || op.rowIndex >= rows.length) return unavailable('invalid_input');
    const a = numeric(cell(rows[op.rowIndex], op.from)), b = numeric(cell(rows[op.rowIndex], op.to));
    if (a === undefined || b === undefined) return unavailable('missing_value');
    if (op.kind === 'percentage' && a === 0) return unavailable('zero_baseline');
    const difference = decimalSum([b, -a]);
    return value(op.kind === 'difference' ? difference : difference / a * 100);
  }
  if (op.kind === 'group') {
    const groups = new Map<string | number | boolean, { rowIndices: number[]; sum: number }>();
    for (const [i, row] of rows.entries()) {
      const key = cell(row, op.field), n = numeric(cell(row, op.measure));
      if ((typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'boolean') || n === undefined || (typeof key === 'string' && /ICN_|ICNCELL_|⟦VALUE:|\[FR_|\[REDACTED/i.test(key))) return unavailable('missing_value');
      if (typeof key === 'number' && !Number.isFinite(key)) return unavailable('missing_value');
      const group = groups.get(key) ?? { rowIndices: [], sum: 0 };
      group.rowIndices.push(i); group.sum = decimalSum(group.rowIndices.map(index => numeric(cell(rows[index], op.measure))!));
      if (!Number.isFinite(group.sum) || Math.abs(group.sum) > Number.MAX_SAFE_INTEGER) return unavailable('numeric_range');
      groups.set(key, group);
    }
    return ok({ groups: [...groups.values()] });
  }
  if (!('field' in op)) return unavailable('invalid_input');
  const numbers = rows.map(row => numeric(cell(row, op.field)));
  if (numbers.some(n => n === undefined)) return unavailable('missing_value');
  const ns = numbers as number[];
  switch (op.kind) {
    case 'sum': case 'avg': { return value(decimalSum(ns, op.kind === 'avg' ? ns.length : 1)); }
    case 'min': case 'max': { const extreme = op.kind === 'min' ? Math.min(...ns) : Math.max(...ns); return ok({ value: extreme, rowIndices: ns.flatMap((n,i) => n === extreme ? [i] : []) }); }
    case 'ranking': case 'extreme_ties': {
      const indices = ns.map((_, i) => i).sort((a,b) => (op.direction === 'asc' ? ns[a]-ns[b] : ns[b]-ns[a]) || a-b);
      return ok({ rowIndices: op.kind === 'ranking' ? indices : indices.filter(i => ns[i] === ns[indices[0]]) });
    }
    case 'filter': {
      if (!Number.isFinite(op.threshold)) return unavailable('invalid_input');
      const t = op.threshold;
      return ok({ rowIndices: ns.flatMap((n,i) => (op.comparator === 'gt' ? n > t : op.comparator === 'gte' ? n >= t : op.comparator === 'lt' ? n < t : op.comparator === 'lte' ? n <= t : n === t) ? [i] : []) });
    }
    case 'ties': { if (!Number.isInteger(op.rowIndex) || op.rowIndex < 0 || op.rowIndex >= ns.length) return unavailable('invalid_input'); return ok({ rowIndices: ns.flatMap((n,i) => n === ns[op.rowIndex] ? [i] : []) }); }
    case 'top': case 'bottom': { if (!Number.isInteger(op.limit) || op.limit < 1 || op.limit > 10000) return unavailable('invalid_input'); return ok({ rowIndices: ns.map((_,i)=>i).sort((a,b)=>(op.kind === 'top' ? ns[b]-ns[a] : ns[a]-ns[b]) || a-b).slice(0,op.limit) }); }
    default: return unavailable('invalid_input');
  }
}
