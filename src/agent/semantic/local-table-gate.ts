import { processEvidence, type EvidenceOperation } from './evidence-processor.js';
import { renderCompleteRows, type Presentation } from './result-renderer.js';

type TableMeasure = { evidenceId: string; fields: string[] } & Extract<EvidenceOperation, { kind: 'top' | 'bottom' | 'ranking' | 'extreme_ties' | 'filter' | 'group' }>;
type Policy = { authorizeLocalDerivation(fields: readonly string[], path: string, values: readonly unknown[], output?: number): unknown; protectDerivedMeasure(value: number, fields: readonly string[], path: string, values: readonly unknown[]): string | undefined; restoreForAnswer(value: unknown): unknown };
export function renderLocalTable(state: { route: string; principal: { tenantId: string; userId: string }; toolResults: readonly any[] }, plan: { operation: string; localMeasure: TableMeasure; evidenceAssessment?: { status: string; evidenceIds: string[] } }, prepared: readonly any[], privacy: Policy, presentation?: Presentation): string | undefined {
  const op = plan.localMeasure;
  const entry = state.toolResults[0], item = prepared[0], raw = entry?.result;
  if (state.route !== 'workspace' || plan.operation !== 'respond' || plan.evidenceAssessment?.status !== 'sufficient' || plan.evidenceAssessment.evidenceIds.length !== 1 || plan.evidenceAssessment.evidenceIds[0] !== 'T1' || op.evidenceId !== 'T1' || state.toolResults.length !== 1 || prepared.length !== 1 || entry?.name !== 'sql_analytics' || item?.toolId !== 'sql_analytics' || entry.scope?.tenantId !== state.principal.tenantId || entry.scope?.userId !== state.principal.userId || entry.execution?.status !== 'completed' || entry.execution.evidence.authorization !== 'authorized' || entry.execution.evidence.completeness !== 'complete') return;
  if (raw?.resultScope !== 'all_matching' || raw.limitReached !== false || raw.contextTruncated || !Array.isArray(raw.rows) || raw.rowCount !== raw.rows.length || raw.rows.length < 1 || raw.rows.length > 100 || !Array.isArray(item.result?.rows) || item.result.rows.length !== raw.rows.length) return;
  const names = op.kind === 'group' ? [op.field, op.measure] : [op.field];
  if (!names.every((name, i) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && raw.columns?.some((c: any) => c.name === name && (op.kind === 'group' && i === 0 ? c.type === 'string' && ['INTERNAL','AGGREGATE'].includes(c.classification) : c.classification === 'AGGREGATE' && ['number','integer'].includes(c.type))))) return;
  const paths = raw.rows.flatMap((_: unknown,i: number) => names.map(n => `rows[${i}].${n}`));
  const values = raw.rows.flatMap((r: any) => names.map(n => Object.hasOwn(r,n) ? r[n] : undefined));
  if (values.some((v: unknown) => v === null || v === undefined || !['number','string'].includes(typeof v) || /ICN_|⟦VALUE:|\[FR_|\[REDACTED/i.test(String(v)))) return;
  const path = `derived.${op.kind}.${names.join('.')}`;
  if (privacy.authorizeLocalDerivation(paths,path,values) !== true) return;
  const result = processEvidence({rows:raw.rows,complete:true},op);
  if (result.status !== 'ok') return;
  let rows: any[];
  if (op.kind === 'group') {
    if (op.field === op.measure || op.fields.length !== 2 || op.fields[0] !== op.field || op.fields[1] !== op.measure || !result.groups) return;
    rows = [];
    for (const group of result.groups) {
      const token = privacy.protectDerivedMeasure(group.sum,paths,path,values);
      if (!token) return;
      rows.push({ [op.field]: item.result.rows[group.rowIndices[0]][op.field], [op.measure]: token });
    }
  } else {
    if (!result.rowIndices) return;
    rows = result.rowIndices.map(i => item.result.rows[i]);
  }
  if (!rows.length) return 'No matching rows.';
  return renderCompleteRows({ raw: {...raw,rows,rowCount:rows.length}, protectedResult:{rows}, fields:op.fields, presentation, authorized:true, restore:v=>privacy.restoreForAnswer(v) });
}
