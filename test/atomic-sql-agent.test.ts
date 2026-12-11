import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { ATOMIC_SQL_SCHEMA } from '../src/agent/semantic/atomic-sql-business-context.js';
import { runAtomicSqlQuestion } from '../src/agent/semantic/atomic-sql-agent.js';
import { getApprovedSqlRelationships } from '../src/agent/semantic/sql-query-validator.js';

function contractFor(measure: string | null, output: string, outputType: 'number' | 'integer' = 'number') {
  return {
    intentEvidence: 'model_proposed',
    measures: measure ? [measure] : [],
    operations: measure
      ? [{ kind: 'aggregate', measure, operation: 'sum', stages: [] }]
      : [{ kind: 'count', output, distinctMeasure: null }],
    dimensions: [], filters: [], periods: [], ordering: [],
    result: { cardinality: 'scalar', groupKeys: [], requiredOutputs: [{ name: output, type: outputType, nullable: true }], emptyRows: 'valid', periodOutputs: [], limit: { rows: 1, intent: 'scalar' } },
  };
}

test('repeated SQL candidates are rejected before a duplicate database execution', async () => {
  let queryCalls = 0;
  let executions = 0;
  let llmCalls = 0;
  const model = {
    withStructuredOutput: (schema: any) => ({ invoke: async () => {
      if (schema.shape?.contract) return { parsed: { contract: contractFor('public.fm_monthly_records.total_fm_hours', 'hours') } };
      queryCalls++;
      return { parsed: {
        sql: 'SELECT sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f LIMIT 1',
        parameters: [],
      } };
    } }),
  };

  await assert.rejects(runAtomicSqlQuestion({
    service: {
      getSchemaCatalog: () => ATOMIC_SQL_SCHEMA,
      getRelationships: () => getApprovedSqlRelationships(),
      execute: async () => {
        executions++;
        throw Object.assign(new Error('SQL_LITERAL_OR_STAR_NOT_ALLOWED'), { code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED' });
      },
    } as any,
    question: 'Average overtime hours by month', history: [],
    runtime: { provider: 'openai', model: 'planner-test', apiKey: 'test' } as any,
    requestId: 'duplicate-candidate-test', signal: new AbortController().signal,
    privacy: createPrivacyGateway(), model,
    consumeLlmCall: () => { llmCalls++; },
  }), { code: 'SQL_ANALYTICS_FAILED' });

  assert.equal(queryCalls, 2);
  assert.equal(executions, 1);
  assert.equal(llmCalls, 3);
});

test('repairs deterministic SQL validation failures without forwarding parameter values', async () => {
  const seenPrompts: string[] = [];
  let generatedQueries = 0;
  let executions = 0;
  let validatedAggregations: unknown;
  let validatedExpressions: unknown;
  const model = {
    withStructuredOutput: (schema: any) => ({ invoke: async (messages: unknown[]) => {
      seenPrompts.push(JSON.stringify(messages));
      if (schema.shape?.contract) return { parsed: { contract: {
        ...contractFor('public.fm_monthly_records.total_fm_hours', 'hours'),
        operations: [
          { kind: 'aggregate', measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum', stages: [] },
          { kind: 'expression', output: 'share', expression: {
          operator: '*',
          left: { operator: '/', left: { measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' }, right: { measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' } },
          right: { constant: '100' },
          } },
        ],
        result: { ...contractFor('public.fm_monthly_records.total_fm_hours', 'share').result,
          requiredOutputs: [{ name: 'share', type: 'number', nullable: true }] },
      } } };
      generatedQueries++;
      return { parsed: generatedQueries === 1 ? {
        sql: 'SELECT sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f WHERE f.year = $1::integer LIMIT 1',
        parameters: ['secret-parameter-sentinel'],
      } : {
        sql: 'SELECT (sum(f.total_fm_hours)::numeric / NULLIF(sum(f.total_fm_hours)::numeric, $1::numeric)) * $2::numeric AS share FROM public.fm_monthly_records f LIMIT 1',
        parameters: ['0', '100'],
      } };
    } }),
  };
  const result = await runAtomicSqlQuestion({
    service: {
      getSchemaCatalog: () => ATOMIC_SQL_SCHEMA,
      getRelationships: () => getApprovedSqlRelationships(),
      execute: async (_sql: string, _parameters: unknown[], receivedContract: { operations: Array<{ kind: string; operation?: string; expression?: unknown }> }) => {
        executions++;
        if (executions === 1) throw Object.assign(new Error('SQL_LITERAL_OR_STAR_NOT_ALLOWED'), { code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED' });
        validatedAggregations = receivedContract.operations.filter(({ kind }) => kind === 'aggregate').map(({ kind: _kind, ...operation }) => operation);
        validatedExpressions = receivedContract.operations.filter(({ kind }) => kind === 'expression').map(({ expression }) => expression);
        return { columns: [{ name: 'hours', type: 'number' }], rows: [{ hours: '42.5' }], rowCount: 1 };
      },
    } as any,
    question: 'Total overtime hours', history: [],
    runtime: { provider: 'openai', model: 'planner-test', apiKey: 'test' } as any,
    requestId: 'sql-repair-test', signal: new AbortController().signal,
    privacy: createPrivacyGateway(), model,
  });

  assert.equal(result.rows[0]?.hours, '42.5');
  assert.equal(result.generationAttempts, 2);
  assert.equal(generatedQueries, 2);
  assert.equal(executions, 2);
  assert.deepEqual(validatedAggregations, [{ measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum', stages: [] }]);
  assert.deepEqual(validatedExpressions, [{
    operator: '*',
    left: { operator: '/', left: { measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' }, right: { measure: 'public.fm_monthly_records.total_fm_hours', operation: 'sum' } },
    right: { constant: '100' },
  }]);
  assert.match(seenPrompts[2]!, /rejectedCandidates/u);
  assert.doesNotMatch(seenPrompts[2]!, /secret-parameter-sentinel/u);
});

test('does not retry non-SQL execution failures', async () => {
  let queryCalls = 0;
  let executions = 0;
  const model = {
    withStructuredOutput: (schema: any) => ({ invoke: async () => {
      if (schema.shape?.contract) return { parsed: { contract: contractFor(null, 'reports', 'integer') } };
      queryCalls++;
      return { parsed: { sql: 'SELECT count(*) AS reports FROM public.daily_reports d LIMIT 1', parameters: [] } };
    } }),
  };
  await assert.rejects(runAtomicSqlQuestion({
    service: {
      getSchemaCatalog: () => ATOMIC_SQL_SCHEMA,
      getRelationships: () => getApprovedSqlRelationships(),
      execute: async () => {
        executions++;
        throw Object.assign(new Error('SQL_EXECUTION_FAILED'), { code: 'SQL_EXECUTION_FAILED', databaseCode: '08006' });
      },
    } as any,
    question: 'Report count', history: [],
    runtime: { provider: 'openai', model: 'planner-test', apiKey: 'test' } as any,
    requestId: 'sql-connection-failure-test', signal: new AbortController().signal,
    privacy: createPrivacyGateway(), model,
  }), { code: 'SQL_EXECUTION_FAILED' });
  assert.equal(queryCalls, 1);
  assert.equal(executions, 1);
});
