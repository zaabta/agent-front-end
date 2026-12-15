// Render only a complete, authorized SQL result selected by the planner.
export function renderCompleteRows(input: {
  raw: any; protectedResult: any; fields: readonly string[];
  onReject?: (reason: string) => void;
  authorized: boolean; allowIntentionalTopN?: boolean; restore: (value: unknown) => unknown;
}): string | undefined {
  const { raw, protectedResult, fields, authorized, restore } = input;
  const reject = (reason: string) => { input.onReject?.(reason); return undefined; };
  if (!authorized) return reject('authorization_or_execution_contract');
  if (!raw) return reject('missing_result');
  if (raw.contextTruncated) return reject('source_truncated');
  const intentionalTopN = input.allowIntentionalTopN === true && raw.resultScope === 'requested_top_n' &&
    raw.orderedTopNEligible === true && raw.hasOrdering === true;
  if (!intentionalTopN) {
    if (raw.limitReached !== false) return reject('limit_not_excluded');
    if (raw.resultScope !== 'all_matching') return reject('result_scope_not_all_matching');
  }
  if (!Array.isArray(raw.rows) || raw.rowCount !== raw.rows.length || raw.rows.length < 1 || raw.rows.length > 100)
    return reject('row_count_contract');
  if (!Array.isArray(protectedResult?.rows) || protectedResult.rows.length !== raw.rows.length)
    return reject('protected_row_count');
  if (!fields.length || new Set(fields).size !== fields.length ||
      !fields.every(field => raw.columns?.some((column: any) => column.name === field)))
    return reject('field_contract');
  const rows = protectedResult.rows;
  if (!rows.every((row: any) => row && fields.every(field => Object.hasOwn(row, field) &&
      (row[field] === null || ['string', 'number', 'boolean'].includes(typeof row[field])))))
    return reject('protected_cell_contract');
  const escape = (value: unknown) => String(value ?? '—').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!))
    .replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').replace(/([`*_\[\]])/g, '\\$1');
  const restored = rows.map((row: any) => fields.map(field => restore(row[field])));
  if (restored.some((row: unknown[]) => row.some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value) ||
      /⟪ICN_|⟦VALUE:|\[FR_|ICNCELL_/.test(String(value))))) return reject('restoration_contract');
  const line = (row: readonly unknown[]) => '| ' + row.map(escape).join(' | ') + ' |';
  const answer = [line(fields), line(fields.map(() => '---')), ...restored.map(line)].join('\n');
  return answer.length <= 100_000 ? answer : reject('output_size_limit');
}

// Render only an already restored scalar. Do not guess units or expose raw schema names.
export function renderLocalScalar(kind: string, restored: unknown): string | undefined {
  if (typeof restored !== 'string' || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(restored) || !Number.isFinite(Number(restored))) return undefined;
  const labels: Record<string, string> = { count: 'COUNT', distinct_count: 'DISTINCT COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', difference: 'Δ', percentage: 'Δ%' };
  if (!Object.hasOwn(labels, kind)) return undefined;
  return `**${labels[kind]}:** ${restored}${kind === 'percentage' ? '%' : ''}`;
}
