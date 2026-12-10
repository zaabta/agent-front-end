import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { RuntimeModelSnapshot } from '../../llm-admin/runtime-model.js';
import type { PrivacyGateway } from '../../privacy/privacy-gateway.js';
import { createLangGraphModel } from '../graph/model-factory.js';
import { invokeStructuredOutput } from '../graph/structured-output.js';
import type { GraphUsage } from '../graph/graph-model-types.js';
import type { AtomicSqlAnalyticsService } from './atomic-sql-analytics.service.js';
import { ATOMIC_SQL_BUSINESS_CONTEXT } from './atomic-sql-business-context.js';
import { describeAtomicSqlStructure, getAtomicSqlCapabilities } from './sql-query-validator.js';

const measureSchema = z.object({ requiredMeasures: z.array(z.string()).max(32) }).strict();

const querySchema = z.object({
  sql: z.string().min(1).max(24_000),
  parameters: z.array(z.union([z.string().max(250), z.null()])).max(32),
}).strict();

export async function runAtomicSqlQuestion(input: {
  service: AtomicSqlAnalyticsService;
  question: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  runtime: RuntimeModelSnapshot;
  requestId: string;
  signal: AbortSignal;
  privacy: Pick<PrivacyGateway, 'setDestination' | 'setExecutionStage' | 'restoreForTool' | 'invoke'>;
  consumeLlmCall?: () => void;
  onUsage?: (record: GraphUsage) => Promise<void> | void;
  model?: { withStructuredOutput: (...args: any[]) => any };
}) {
  const catalog = input.service.getSchemaCatalog();
  const capabilities = getAtomicSqlCapabilities(input.service.getRelationships());
  const schemaContext = Object.fromEntries(Object.entries(catalog).map(([relation, value]) => [relation,
    Object.fromEntries(Object.entries(value.columns).map(([name, column]) => [name, {
      type: column.type, databaseType: column.databaseType, classification: column.classification, selectable: column.selectable,
    }])),
  ]));
  const baseModel = input.model ?? createLangGraphModel(input.runtime);
  input.privacy.setDestination(input.runtime);
  input.privacy.setExecutionStage('tool_execution');
  const question = new HumanMessage(JSON.stringify({ question: input.question, conversation: input.history.slice(-6).map(({ role, content }) => ({ role, content: content.slice(-1500) })) }));
  const planStartedAt = performance.now();
  const plan = await invokeStructuredOutput({
    node: 'planner', schemaName: 'atomicSqlMeasurePlan', schema: measureSchema,
    runtime: input.runtime, requestId: input.requestId,
    messages: [new SystemMessage(`Identify the requested business measures independently of SQL. Return fully qualified approved numeric aggregate source columns; empty only for pure counts or category-only requests. Current question takes precedence over history. Do not generate SQL. Schema: ${JSON.stringify(schemaContext)}\nBusiness context: ${ATOMIC_SQL_BUSINESS_CONTEXT}`), question],
    beforeAttempt: input.consumeLlmCall,
    invoke: (request) => input.privacy.invoke(baseModel.withStructuredOutput(measureSchema, { strict: false, includeRaw: true }), request, { signal: input.signal }, 'planner', input.runtime),
  });
  await input.onUsage?.({ requestId: input.requestId, role: 'PLANNER', usage: (plan.raw as any)?.raw?.usage_metadata, latencyMs: Math.round(performance.now() - planStartedAt), status: 'success' });
  const restoredPlan = measureSchema.parse(input.privacy.restoreForTool(plan.parsed, { type: 'object', properties: {
    requiredMeasures: { type: 'array', items: { type: 'string' } },
  } }));
  const requiredMeasures = [...new Set(restoredPlan.requiredMeasures)];
  for (const measure of requiredMeasures) {
    const split = measure.lastIndexOf('.');
    const column = catalog[measure.slice(0, split)]?.columns[measure.slice(split + 1)];
    const type = column?.databaseType ?? column?.type;
    if (!column?.selectable || column.classification !== 'AGGREGATE' || !['numeric', 'integer', 'smallint', 'bigint', 'real', 'double precision'].includes(type ?? ''))
      throw new Error('SQL_SEMANTIC_METRIC_MISMATCH');
  }
  const model = baseModel.withStructuredOutput(querySchema, { strict: false, includeRaw: true });
  let correction: string | undefined;
  let previousCandidate: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [
      new SystemMessage(`Generate exactly one PostgreSQL 16 SELECT query for the user's request. Use only the supplied authorized schema and business context. SQL capabilities (mandatory): ${JSON.stringify(capabilities)}. Do not use UNION, INTERSECT or EXCEPT. Use conditional aggregation or window functions instead. Use numeric without precision/scale modifiers. Reuse identical typed parameters where appropriate. Use the independently selected required measures: ${JSON.stringify(requiredMeasures)}. Preserve them across corrections. Return SQL with $1 parameters and a parameters array; never interpolate values. Bound parameter values are passed as text, so explicitly cast each placeholder to the compared column's schema type (for example, $1::integer for integer columns). Give every projected expression an explicit AS alias in every SELECT, including CTEs. Every outermost SELECT MUST end with an explicit integer LIMIT between 1 and 100, including scalar aggregates. Use a literal integer only for LIMIT or OFFSET. Bind ALL other constants, including zero in COALESCE or NULLIF, percentage multipliers, CASE values, rounding precision and IN/BETWEEN values. Cast each parameter to its intended PostgreSQL type. Use numeric arithmetic for ratios and NULLIF with a typed zero parameter for division safety. Never expose a personal identifier, email, or expression derived from one in the final result. Identifiers may be used internally for verified joins, grouping, and distinct-count calculations when required; keep them out of final projections and final grouping. Use only verified relationships and do not infer unavailable values or external database connections. Use non-recursive CTEs and explicit named projections. Do not use generate_series, set-returning functions in FROM, recursive CTEs, or unverified joins between derived sources. For monthly trends, group existing records by period and use supported window functions over grouped results; do not invent missing periods. For ratios and shares, prefer window aggregates over grouped results instead of joining a scalar totals CTE. For distinct-person denominators, use COUNT(DISTINCT approved_identifier) directly where possible; never project the identifier itself. If a requested calculation cannot be expressed safely, do not substitute a different metric.\nSchema: ${JSON.stringify(schemaContext)}\nBusiness context: ${ATOMIC_SQL_BUSINESS_CONTEXT}${correction ? `\nPrevious query rejected: ${correction}. Required measures from the original plan: ${JSON.stringify(requiredMeasures ?? [])}. SQL_FUNCTION_NOT_ALLOWED or SQL_CAST_NOT_ALLOWED means use only the shared capabilities. SQL_SELECT_FIELD_NOT_ALLOWED or SQL_SELECT_OPERATION_NOT_ALLOWED means rewrite without set operations. SQL_PARAMETERS_INVALID means reuse parameters and stay within the limit. Required measures from the original plan: ${JSON.stringify(requiredMeasures ?? [])}. SQL_SEMANTIC_METRIC_MISMATCH means project calculations derived from every required measure, not a substitute. SQL_COLUMN_NOT_AUTHORIZED means select an exact column from the supplied schema, never invent a name. Correct the reported error: SQL_LITERAL_OR_STAR_NOT_ALLOWED means bind every expression constant (including arithmetic and function arguments); SQL_RESULT_LIMIT_REQUIRED means add an explicit outer LIMIT; SQL_AST_NODE_NOT_ALLOWED means use supported expressions, or rewrite IN/BETWEEN using comparisons and boolean operators. SQL_FROM_FORM_NOT_ALLOWED or SQL_RECURSIVE_CTE_NOT_ALLOWED means rewrite using existing rows and non-recursive CTEs. SQL_JOIN_RELATIONSHIP_NOT_VERIFIED or SQL_JOIN_CARDINALITY_NOT_SAFE means use a verified relationship in its permitted direction or eliminate the join using grouped/window aggregation; never guess a join key. SQL_OUTPUT_ALIAS_REQUIRED means give every projected expression an explicit unique ASCII alias. SQL_PROTECTED_COLUMN_PROJECTION means keep identifiers internal and use authorized distinct counts, not raw identifiers. Preserve the requested metric and scope.` : ''}`),
      new HumanMessage(JSON.stringify({ question: input.question, conversation: input.history.slice(-6).map(({ role, content }) => ({ role, content: content.slice(-1500) })) })),
    ];
    input.privacy.setDestination(input.runtime);
    input.privacy.setExecutionStage('tool_execution');
    const startedAt = performance.now();
    let generatedSql: string | undefined;
    try {
      const generated = await invokeStructuredOutput({
        node: 'planner', schemaName: 'atomicSqlQuery', schema: querySchema,
        runtime: input.runtime, requestId: input.requestId, messages,
        beforeAttempt: input.consumeLlmCall,
        invoke: (request) => input.privacy.invoke(model, request, { signal: input.signal }, 'planner', input.runtime),
      });
      generatedSql = generated.parsed.sql;
      const candidate = JSON.stringify(generated.parsed);
      if (candidate === previousCandidate) throw new Error('SQL_REPEATED_CANDIDATE');
      previousCandidate = candidate;
      await input.onUsage?.({ requestId: input.requestId, role: 'PLANNER', usage: (generated.raw as any)?.raw?.usage_metadata,
        latencyMs: Math.round(performance.now() - startedAt), status: 'success' });
      const restored = input.privacy.restoreForTool(generated.parsed, { type: 'object', properties: {
        sql: { type: 'string' }, parameters: { type: 'array', items: { type: 'string' } },
      } }) as typeof generated.parsed;
      const result = await input.service.execute(restored.sql, restored.parameters, input.signal, requiredMeasures);
      console.info(JSON.stringify({ event: 'atomic_sql_query_complete', requestId: input.requestId, attempt: attempt + 1,
        sqlStructure: await describeAtomicSqlStructure(restored.sql), status: 'completed', rowCount: result.rowCount,
        durationMs: Math.round(performance.now() - startedAt) }));
      return { ...result, execution: { status: 'completed' as const }, generationAttempts: generated.attempts };
    } catch (error) {
      const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
      const code = typeof value.code === 'string' && /^[A-Z0-9_]{3,80}$/.test(value.code)
        ? value.code : error instanceof Error && /^SQL_[A-Z0-9_]+$/.test(error.message) ? error.message : 'SQL_QUERY_INVALID';
      const databaseCode = typeof value.databaseCode === 'string' && /^[0-9A-Z]{5}$/.test(value.databaseCode) ? value.databaseCode : undefined;
      const fieldPath = typeof value.fieldPath === 'string' && /^[a-z_][a-z0-9_.\[\]]{0,95}$/i.test(value.fieldPath) ? value.fieldPath : undefined;
      const astNodeType = typeof value.astNodeType === 'string' && /^[A-Z][A-Za-z0-9_]{0,39}$/.test(value.astNodeType) ? value.astNodeType : undefined;
      correction = [code, fieldPath, astNodeType, databaseCode ? `PostgreSQL SQLSTATE ${databaseCode}` : undefined,
        databaseCode === '42883' ? 'Cast text-bound parameters to the operand column types' : undefined]
        .filter(Boolean).join(' ');
      console.info(JSON.stringify({ event: 'atomic_sql_query_rejected', requestId: input.requestId, attempt: attempt + 1, errorCode: code,
        ...(fieldPath ? { fieldPath } : {}), ...(astNodeType ? { astNodeType } : {}),
        ...(generatedSql ? { sqlStructure: await describeAtomicSqlStructure(generatedSql) } : {}),
        ...(databaseCode ? { databaseCode } : {}), durationMs: Math.round(performance.now() - startedAt) }));
      if (input.signal.aborted) throw new Error('SQL_QUERY_CANCELLED');
      if (attempt === 1) break;
    }
  }
  throw Object.assign(new Error('SQL_ANALYTICS_FAILED'), { code: 'SQL_ANALYTICS_FAILED', recoverable: true });
}

