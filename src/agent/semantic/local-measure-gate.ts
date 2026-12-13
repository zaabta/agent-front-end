import { processEvidence } from './evidence-processor.js';

type Measure = { evidenceId: string; kind: 'difference' | 'percentage'; from: string; to: string; rowIndex: number };
type Plan = { operation: string; localMeasure?: Measure; evidenceAssessment?: { status: string; evidenceIds: string[] } };
type State = { route: string; principal: { tenantId: string; userId: string }; toolResults: readonly { name: string; result: unknown; scope?: { tenantId: string; userId: string }; execution?: { status: string; evidence: { authorization: string; completeness: string } } }[] };
type Policy = { authorizeLocalDerivation(fields: readonly string[], path: string): boolean; protectDerivedMeasure(value: number, fields: readonly string[], path: string): string | undefined };
const skip = (reason: string) => ({ status: 'skipped' as const, reason });
// Preserve the existing authorization gates. Diagnostics contain no operands or field names.
export function evaluateLocalMeasure(state: State, plan: Plan, preparedCount: number, privacy: Policy) {
  const local = plan.localMeasure;
  if (state.route !== 'workspace' || plan.operation !== 'respond') return skip('not_workspace_response');
  if (!local) return skip('not_selected');
  if (plan.evidenceAssessment?.status !== 'sufficient' || !plan.evidenceAssessment.evidenceIds.includes(local.evidenceId)) return skip('assessment');
  if (state.toolResults.length !== 1 || preparedCount !== 1 || local.evidenceId !== 'T1' || local.rowIndex !== 0 || local.from === local.to) return skip('selection');
  const entry = state.toolResults[0];
  if (entry.name !== 'sql_analytics') return skip('tool');
  if (entry.scope?.tenantId !== state.principal.tenantId || entry.scope?.userId !== state.principal.userId) return skip('scope');
  if (!entry.execution) return skip('missing_execution');
  if (entry.execution.status !== 'completed' || entry.execution.evidence.authorization !== 'authorized' || entry.execution.evidence.completeness !== 'complete') return skip('execution');
  const raw = entry.result as { resultScope?: string; limitReached?: boolean; contextTruncated?: boolean; rowCount?: number; rows?: Record<string, unknown>[]; columns?: { name: string; type: string; classification: string }[] } | undefined;
  if (raw?.resultScope !== 'all_matching' || raw.limitReached !== false || raw.contextTruncated || raw.rowCount !== 1 || !Array.isArray(raw.rows) || raw.rows.length !== 1) return skip('coverage');
  if (![local.from, local.to].every(name => raw.columns?.some(column => column.name === name && column.classification === 'AGGREGATE' && ['number', 'integer'].includes(column.type)))) return skip('column_contract');
  const fields = [local.from, local.to].map(name => `rows[0].${name}`);
  const path = `derived.${local.kind}.${local.from}.${local.to}`;
  if (!privacy.authorizeLocalDerivation(fields, path)) return skip('policy_denied');
  const computed = processEvidence({ rows: raw.rows, complete: true }, local);
  if (computed.status !== 'ok' || computed.value === undefined) return skip('calculation_unavailable');
  const value = privacy.protectDerivedMeasure(computed.value, fields, path);
  if (value === undefined) return skip('output_denied');
  return { status: 'ok' as const, kind: local.kind, value };
}
