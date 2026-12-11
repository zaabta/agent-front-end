import assert from 'node:assert/strict';
import test from 'node:test';
import { atomicSqlSemanticContractSchema } from '../src/agent/semantic/atomic-sql-semantic-contract.js';

const valid = {
  intentEvidence: 'model_proposed' as const,
  measures: ['public.fm_monthly_records.total_fm_hours'],
  operations: [{ kind: 'aggregate' as const, measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' as const, stages: [] }],
  dimensions: [{ source: 'public.fm_monthly_records.year', output: 'year', bucket: 'none' }],
  filters: [], periods: [], ordering: [],
  result: { cardinality: 'grouped' as const, groupKeys: ['year'], requiredOutputs: [
    { name: 'year', type: 'integer' as const, nullable: false }, { name: 'hours', type: 'number' as const, nullable: true },
  ], emptyRows: 'valid', periodOutputs: [], limit: { rows: 20, intent: 'bounded' as const } },
};

test('requires one coherent contract with a result grain, outputs, and limit intent', () => {
  assert.equal(atomicSqlSemanticContractSchema.safeParse(valid).success, true);
  assert.equal(atomicSqlSemanticContractSchema.safeParse({ ...valid, result: { ...valid.result, groupKeys: ['missing'] } }).success, false);
  assert.equal(atomicSqlSemanticContractSchema.safeParse({ ...valid, result: { ...valid.result, limit: { rows: 20, intent: 'top_n' } } }).success, false);
  assert.equal(atomicSqlSemanticContractSchema.safeParse({ ...valid, periods: [
    { id: 'baseline', column: 'x.date', start: '2026-01-01', endExclusive: '2026-02-01', role: 'baseline' },
    { id: 'baseline', column: 'x.date', start: '2026-02-01', endExclusive: '2026-03-01', role: 'target' },
  ] }).success, false);
});

test('requires deterministic one-period-to-output mappings', () => {
  const comparison = {
    kind: 'comparison' as const, output: 'delta', measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' as const,
    baselinePeriodId: 'baseline', baselineOutput: 'hours', targetPeriodId: 'target', targetOutput: 'hours', calculation: 'absolute_difference' as const,
  };
  const plan = { ...valid, operations: [comparison], periods: [
    { id: 'baseline', column: 'public.fm_monthly_records.report_date', start: '2025-01-01', endExclusive: '2026-01-01', role: 'baseline' as const },
    { id: 'target', column: 'public.fm_monthly_records.report_date', start: '2026-01-01', endExclusive: '2027-01-01', role: 'target' as const },
  ], result: { ...valid.result, groupKeys: [], cardinality: 'scalar' as const,
    requiredOutputs: [{ name: 'hours', type: 'number' as const, nullable: true }, { name: 'delta', type: 'number' as const, nullable: true }],
    periodOutputs: [{ periodId: 'baseline', output: 'hours' }, { periodId: 'target', output: 'hours' }],
    limit: { rows: 1, intent: 'scalar' as const } } };
  assert.equal(atomicSqlSemanticContractSchema.safeParse(plan).success, false);
});
