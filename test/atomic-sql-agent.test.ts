import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { ATOMIC_SQL_SCHEMA } from '../src/agent/semantic/atomic-sql-business-context.js';
import { runAtomicSqlQuestion } from '../src/agent/semantic/atomic-sql-agent.js';
import { getApprovedSqlRelationships } from '../src/agent/semantic/sql-query-validator.js';

test('repeated SQL candidates are rejected before a duplicate database execution', async () => {
  let queryCalls = 0;
  let executions = 0;
  let llmCalls = 0;
  const model = {
    withStructuredOutput: (schema: any) => ({ invoke: async () => {
      if (schema.shape?.requiredMeasures) return { parsed: { requiredMeasures: ['public.fm_monthly_records.total_fm_hours'] } };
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
