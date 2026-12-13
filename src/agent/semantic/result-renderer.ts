// Render only a complete, authorized SQL result selected by the planner.
export function renderCompleteRows(input: {
  raw: any; protectedResult: any; fields: readonly string[];
  authorized: boolean; restore: (value: unknown) => unknown;
}): string | undefined {
  const { raw, protectedResult, fields, authorized, restore } = input;
  if (!authorized || !raw || raw.contextTruncated || raw.limitReached !== false ||
      raw.resultScope !== 'all_matching' || !Array.isArray(raw.rows) ||
      raw.rowCount !== raw.rows.length || raw.rows.length < 1 || raw.rows.length > 100 ||
      !Array.isArray(protectedResult?.rows) || protectedResult.rows.length !== raw.rows.length ||
      !fields.length || new Set(fields).size !== fields.length ||
      !fields.every(field => raw.columns?.some((column: any) => column.name === field))) return;
  const rows = protectedResult.rows;
  if (!rows.every((row: any) => row && fields.every(field => Object.hasOwn(row, field) &&
      (row[field] === null || ['string', 'number', 'boolean'].includes(typeof row[field]))))) return;
  const escape = (value: unknown) => String(value ?? '—').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!))
    .replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').replace(/([`*_\[\]])/g, '\\$1');
  const restored = rows.map((row: any) => fields.map(field => restore(row[field])));
  if (restored.some((row: unknown[]) => row.some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value) ||
      /⟪ICN_|⟦VALUE:|\[FR_|ICNCELL_/.test(String(value))))) return;
  const line = (row: readonly unknown[]) => '| ' + row.map(escape).join(' | ') + ' |';
  const answer = [line(fields), line(fields.map(() => '---')), ...restored.map(line)].join('\n');
  return answer.length <= 100_000 ? answer : undefined;
}
