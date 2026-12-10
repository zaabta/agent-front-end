import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSemanticAnalyticsSubgraph } from '../src/agent/semantic/semantic-analytics-subgraph.js';
import { calculateSemanticValue, rankSemanticRows } from '../src/agent/semantic/semantic-calculations.js';

const measure = 'FmMonthlyRecords.totalFmHours';
const period = 'FmMonthlyRecords.period';
const catalog = { domains: [{
  name: 'FmMonthlyRecords',
  measures: [{ name: measure, type: 'sum', title: 'Overtime hours', meta: { unit: 'hours' } }],
  dimensions: [{ name: period, type: 'time', title: 'Period' }],
  segments: [],
}] };

test('semantic subgraph executes comparison periods by explicit ids and returns a typed completeness result', async () => {
  const ranges = [
    { id: 'october', start: '2026-10-01', end: '2026-10-31' },
    { id: 'november', start: '2026-11-01', end: '2026-11-30' },
  ];
  const executed: string[] = [];
  const service = {
    discover: async () => catalog,
    query: async (query: any) => {
      const range = query.timeDimensions[0].dateRange as string[];
      executed.push(range[0]!);
      const october = range[0] === ranges[0]!.start;
      return {
        query,
        data: [{ [measure]: october ? '373087.50' : '376787.50', [period]: `${range[0]}T00:00:00.000Z` }],
        annotation: { measures: { [measure]: { type: 'number', title: 'Overtime hours', meta: { unit: 'hours' } } } },
        execution: { status: 'completed' },
      };
    },
    explain: async () => ({ status: 'unsupported' }),
  };
  const subgraph = createSemanticAnalyticsSubgraph(service as any);
  const intent = {
    domain: 'FmMonthlyRecords', operations: ['comparison', 'difference', 'percentage_change'],
    measures: [measure], dimensions: [period], filters: [], dateRanges: ranges,
    granularity: 'month', grouping: [], comparison: { baseline: 'october', target: 'november' },
    calculations: [], requiredEvidence: [measure, period],
  };
  const result = await subgraph.invoke({
    operation: 'query',
    query: { measures: [measure], timeDimensions: [{ dimension: period, granularity: 'month', compareDateRange: ranges.map(({ start, end }) => [start, end]) }] },
    intent,
  }) as any;
  assert.deepEqual(executed, ['2026-10-01', '2026-11-01']);
  assert.deepEqual(result.analyticalResult.periods.map(({ id }: any) => id), ['october', 'november']);
  assert.equal(result.analyticalResult.comparisons[0].difference, '3700');
  assert.equal(result.analyticalResult.comparisons[0].percentageChange, '0.99172446');
  assert.deepEqual(result.analyticalResult.evidenceAssessment, {
    execution: 'completed', schema: 'valid', authorization: 'authorized', completeness: 'complete',
    intentSatisfied: true, answerVerified: 'verified', reason: 'validated_intent_query_and_result',
  });
});

test('semantic intent rejects unselected calculation operands and unsupported unit combinations', async () => {
  const service = {
    discover: async () => ({ domains: [{ ...catalog.domains[0], measures: [
      ...catalog.domains[0].measures,
      { name: 'FmMonthlyRecords.recordCount', type: 'count', title: 'Records', meta: { unit: 'reports' } },
    ] }] }),
    query: async () => { throw new Error('invalid intent must not execute'); },
    explain: async () => ({ status: 'unsupported' }),
  };
  const subgraph = createSemanticAnalyticsSubgraph(service as any);
  const result = await subgraph.invoke({ operation: 'query', query: { measures: [measure] }, intent: {
    domain: 'FmMonthlyRecords', operations: ['difference'], measures: [measure], dimensions: [], filters: [], dateRanges: [],
    grouping: [], calculations: [{ name: 'unusedDifference', title: 'Difference', operation: 'difference', left: measure, right: 'FmMonthlyRecords.normalWorkingHours', unit: 'hours' }],
    requiredEvidence: [measure],
  } }) as any;
  assert.equal(result.execution.status, 'invalid');
  assert.equal(result.execution.error.code, 'SEMANTIC_CALCULATION_OPERAND_UNAVAILABLE');

  const incompatible = await subgraph.invoke({ operation: 'query', query: { measures: [measure, 'FmMonthlyRecords.recordCount'] }, intent: {
    domain: 'FmMonthlyRecords', operations: ['difference'], measures: [measure, 'FmMonthlyRecords.recordCount'], dimensions: [], filters: [], dateRanges: [],
    grouping: [], calculations: [{ name: 'incompatibleDifference', title: 'Difference', operation: 'difference', left: measure, right: 'FmMonthlyRecords.recordCount', unit: 'hours' }],
    requiredEvidence: [measure, 'FmMonthlyRecords.recordCount'],
  } }) as any;
  assert.equal(incompatible.execution.error.code, 'SEMANTIC_INCOMPATIBLE_UNITS');
});

test('completed Cube execution is incomplete when the selected measure is missing from rows', async () => {
  const service = {
    discover: async () => catalog,
    query: async (query: unknown) => ({ query, data: [{ unrelated: '100' }], execution: { status: 'completed' } }),
  };
  const result = await createSemanticAnalyticsSubgraph(service as any).invoke({
    operation: 'query', query: { measures: [measure] },
    intent: {
      domain: 'FmMonthlyRecords', operations: ['aggregate'], measures: [measure], dimensions: [], filters: [], dateRanges: [],
      grouping: [], calculations: [], requiredEvidence: [measure],
    },
  }) as any;
  assert.equal(result.execution.status, 'completed');
  assert.equal(result.analyticalResult.evidenceAssessment.completeness, 'incomplete');
  assert.equal(result.analyticalResult.evidenceAssessment.reason, 'required_member_missing_from_result');
});

test('semantic decimal calculations preserve exact decimal strings and handle zero denominators', () => {
  assert.deepEqual(calculateSemanticValue({ name: 'diff', title: 'Difference', operation: 'difference', left: 'a', right: 'b', unit: 'hours' }, { a: '100.10', b: '99.99' }), {
    status: 'complete', value: '-0.11', unit: 'hours',
  });
  assert.deepEqual(calculateSemanticValue({ name: 'pct', title: 'Change', operation: 'percentage_change', left: 'a', right: 'b', unit: 'percent' }, { a: '0', b: '10' }), {
    status: 'incomplete', reason: 'percentage_change_baseline_is_zero',
  });
  assert.deepEqual(calculateSemanticValue({ name: 'ratio', title: 'Ratio', operation: 'ratio', left: 'a', right: 'b' }, { a: '2', b: '0' }), {
    status: 'incomplete', reason: 'calculation_denominator_is_zero',
  });
});

test('semantic ranking compares decimal strings without floating point and preserves ties', () => {
  const rows = [{ score: '100.20', id: 'a' }, { score: '100.2', id: 'b' }, { score: '9.99', id: 'c' }];
  assert.deepEqual(rankSemanticRows(rows, 'score', 'desc', 2).map(({ id }) => id), ['a', 'b']);
});
