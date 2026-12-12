import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { config } from '../src/config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { resolveRuntimeModels, modelForRole } from '../src/llm-admin/runtime-model.js';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { loadPrivacyPolicyConfig } from '../src/privacy/privacy-policies.js';
import { AtomicSqlAnalyticsService } from '../src/agent/semantic/atomic-sql-analytics.service.js';
import { validateAtomicSqlDatabaseTarget, assertRestrictedAtomicSqlDatabaseRole } from '../src/agent/semantic/atomic-sql-analytics.service.js';
import { createAgentToolRegistry, sqlAnalyticsEvidence } from '../src/agent/tools/tool-registry.js';
import { createAnswerProvider } from '../src/agent/graph/answer-provider.js';
import { runAtomicSqlQuestion } from '../src/agent/semantic/atomic-sql-agent.js';
import type { AuthPrincipal } from '../src/auth/auth.types.js';

const expected = [200_000, 376_787.5, 7_500] as const;
const questions = [
  'Toplam kaç günlük rapor var?',
  "Kasım 2026'da toplam fazla mesai kaç saat?",
  '2026 yılında en az üç farklı ayda FM limitini aşan kaç personel var?',
];
const references = [
  { sql: 'SELECT count(*) AS answer FROM report_assistant.reports LIMIT 1', parameters: [] as string[] },
  { sql: 'SELECT sum(f.total_fm_hours) AS answer FROM public.fm_monthly_records f WHERE f.year = $1::integer AND f.month = $2::integer LIMIT 1', parameters: ['2026', '11'] },
  { sql: `WITH qualifying_people AS (
    SELECT f.personnel_id AS internal_person_key
    FROM public.fm_monthly_records f
    WHERE f.year = $1::integer AND f.limit_status = $2
    GROUP BY f.personnel_id
    HAVING count(DISTINCT f.month) >= $3::integer
  ) SELECT count(*) AS answer FROM qualifying_people LIMIT 1`, parameters: ['2026', 'limitExceeded', '3'] },
];

function numeric(value: unknown) { return Number(typeof value === 'bigint' ? value.toString() : value); }

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('LIVE_SQL_ACCEPTANCE_DISABLED_IN_PRODUCTION');
  if (!config.semanticDatabaseUrl) throw new Error('ATOMIC_SEMANTIC_DATABASE_URL_REQUIRED');
  const target = validateAtomicSqlDatabaseTarget(config.semanticDatabaseUrl).toString();
  await assertRestrictedAtomicSqlDatabaseRole(target, 'atomic_ai_test');
  const atomic = new AtomicSqlAnalyticsService();
  await atomic.onModuleInit();
  const app = new PrismaService();
  await app.$connect();
  const referenceDb = new PrismaClient({ datasources: { db: { url: target } } });
  try {
    const runtime = await resolveRuntimeModels(app);
    const plannerRuntime = modelForRole(runtime, 'PLANNER');
    const answerRuntime = modelForRole(runtime, 'ANSWER');
    console.info(JSON.stringify({ event: 'atomic_sql_runtime_model', provider: plannerRuntime.provider, model: plannerRuntime.model }));
    const referenceValues: number[] = [];
    for (let index = 0; index < references.length; index++) {
      const reference = references[index]!;
      const referenceStarted = performance.now();
      const expectedRows = await referenceDb.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        await tx.$executeRawUnsafe('SET LOCAL search_path TO pg_catalog');
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '15000ms'");
        return tx.$queryRawUnsafe<Array<{ answer: unknown }>>(reference.sql, ...reference.parameters);
      }, { maxWait: 3_000, timeout: 18_000 });
      const referenceValue = numeric(expectedRows[0]?.answer);
      console.info(JSON.stringify({ event: 'atomic_sql_reference_value', referenceIndex: index + 1,
        value: Number.isFinite(referenceValue) ? referenceValue : null }));
      assert.ok(Number.isFinite(referenceValue), 'reference query must return a numeric aggregate');

      const serviceResult = await atomic.execute(reference.sql, reference.parameters);
      assert.equal(numeric(serviceResult.rows[0]?.answer), referenceValue,
        `validated SQL service reference ${index + 1}: actual=${numeric(serviceResult.rows[0]?.answer)}, expected=${referenceValue}`);
      referenceValues.push(referenceValue);
      console.info(JSON.stringify({ event: 'atomic_sql_reference_verified', referenceIndex: index + 1,
        result: referenceValue, status: 'matched', acceptanceExpected: expected[index], acceptanceExpectedMatched: referenceValue === expected[index],
        postgresAndServiceDurationMs: Math.round(performance.now() - referenceStarted) }));
    }

    const user = config.installationOwnerUserId
      ? await app.user.findUnique({ where: { id: config.installationOwnerUserId }, select: { id: true, disabledAt: true, memberships: { select: { tenantId: true } } } })
      : null;
    const membership = user?.memberships.find(({ tenantId }) => tenantId === config.companyWorkspaceId);
    const principal: AuthPrincipal | undefined = user && !user.disabledAt && membership
      ? { userId: user.id, tenantId: membership.tenantId, authMethod: 'jwt' }
      : undefined;
    if (!principal) console.info(JSON.stringify({ event: 'atomic_sql_authenticated_tool_acceptance_unavailable',
      reason: 'AUTHORIZED_LOCAL_TEST_PRINCIPAL_UNAVAILABLE', authorization: 'not_tested' }));
    const registry = createAgentToolRegistry({
      typegraph: {} as any,
      atomicSqlAnalytics: atomic,
      capabilities: { sqlAnalytics: true, rag: false, mcp: false, customTools: false },
    });
    const catalog = principal ? await registry.catalog(principal) : [];
    if (principal && !catalog.some(({ id }) => id === 'sql_analytics')) throw new Error('SQL_ANALYTICS_TOOL_NOT_REGISTERED');
    const policy = await loadPrivacyPolicyConfig(app, principal?.tenantId);

    for (let index = 0; index < questions.length; index++) {
      const referenceValue = referenceValues[index]!;
      const privacy = createPrivacyGateway(policy, principal?.tenantId);
      const requestId = randomUUID();
      let generationCalls = 0;
      let generatedResult: number | undefined;
      let finalAnswer: string | undefined;
      const requestStarted = performance.now();
      const signal = new AbortController().signal;
      const run = (task = questions[index]!) => runAtomicSqlQuestion({
        service: atomic, question: task, history: [], runtime: plannerRuntime, requestId,
        signal, privacy, consumeLlmCall: () => { generationCalls++; },
      });
      try {
      const execution = principal ? await registry.execute({ id: 'sql_analytics', args: { task: questions[index]! } }, {
        principal, route: 'workspace', signal, requestId, invocationId: randomUUID(),
        maxContextChars: plannerRuntime.maxContextChars ?? 16_000, catalog,
        audit: async (action, details) => { await app.auditLog.create({ data: {
          tenantId: principal.tenantId, userId: principal.userId, action, details: details as any,
        } }); },
        restore: (value, schema) => privacy.restoreForTool(value, schema),
        runSqlAnalytics: run,
      }) : { status: 'executed' as const, result: { ...sqlAnalyticsEvidence(await run()), scope: {
        tenantId: 'isolated-sql-test', userId: 'isolated-sql-test',
      } } };
      assert.equal(execution.status, 'executed', `isolated SQL execution ${index + 1}`);
      const answer = await createAnswerProvider({ privacy })({
        route: 'workspace', message: questions[index]!, history: [], memories: [], catalog,
        toolResults: [execution.result], principal: principal ?? { userId: 'isolated-sql-test', tenantId: 'isolated-sql-test', authMethod: 'jwt' },
        signal, requestId, runtime: { answer: answerRuntime }, sourceLimitations: [], pendingToolCall: null,
        llmCalls: generationCalls, startedAt: requestStarted,
      } as any);
      assert.equal(answer.outcome, 'success', `dynamic answer generation ${index + 1}`);
      const text = answer.answer;
      const resultValues = (execution.result.result as { rows: Array<Record<string, unknown>> }).rows;
      const resultNumber = numeric(resultValues[0] && Object.values(resultValues[0])[0]);
      generatedResult = resultNumber;
      finalAnswer = text;
      console.info(JSON.stringify({ event: 'atomic_sql_generated_aggregate', requestId, questionIndex: index + 1,
        referenceResult: referenceValue, generatedResult: resultNumber }));
      assert.equal(resultNumber, referenceValue, `LLM-generated SQL result must match independent PostgreSQL reference ${index + 1}`);
      assert.match(text, /\d/, `final answer ${index + 1} contains a numeric result`);
      assert.doesNotMatch(text, /⟦VALUE:|\[REDACTED\]/, `final answer ${index + 1} has restored values`);
      const metrics = privacy.snapshotMetrics();
      console.info(JSON.stringify({ event: 'atomic_sql_live_acceptance', requestId, questionIndex: index + 1,
        tool: principal ? 'sql_analytics' : 'sql_analytics_direct_isolation', authorization: principal ? 'verified' : 'not_tested',
        executionStatus: 'completed',
        referenceResult: referenceValue, generatedResult: resultNumber, acceptanceExpected: expected[index],
        acceptanceExpectedMatched: resultNumber === expected[index], finalAnswer: text,
        generationCalls, executionDurationMs: Math.round(performance.now() - requestStarted),
        privacy: { providerTrust: metrics.providerTrust, maskedValues: metrics.maskedValueCount,
          redactedValues: metrics.redactedValueCount, restoredValues: metrics.restoredValueCount,
          unresolvedReferences: metrics.unresolvedReferenceCount,
          unresolvedRequestReferences: metrics.unresolvedRequestReferenceCount },
      }));
      privacy.reset();
      } catch (error) {
        const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
        const errorCode = typeof value.code === 'string' && /^[A-Z0-9_]{3,80}$/.test(value.code)
          ? value.code : error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : 'SQL_ANALYTICS_FAILED';
        const metrics = privacy.snapshotMetrics();
        console.info(JSON.stringify({ event: 'atomic_sql_live_acceptance', requestId, questionIndex: index + 1,
          tool: principal ? 'sql_analytics' : 'sql_analytics_direct_isolation', authorization: principal ? 'verified' : 'not_tested',
          executionStatus: 'failed', errorCode, referenceResult: referenceValue,
          acceptanceExpected: expected[index], ...(generatedResult !== undefined ? { generatedResult } : {}),
          ...(finalAnswer ? { finalAnswer } : {}), generationCalls,
          executionDurationMs: Math.round(performance.now() - requestStarted),
          privacy: { providerTrust: metrics.providerTrust, maskedValues: metrics.maskedValueCount,
            redactedValues: metrics.redactedValueCount, restoredValues: metrics.restoredValueCount,
            unresolvedReferences: metrics.unresolvedReferenceCount,
            unresolvedRequestReferences: metrics.unresolvedRequestReferenceCount },
        }));
        privacy.reset();
      }
    }
    if (referenceValues.some((value, index) => value !== expected[index])) process.exitCode = 1;
  } finally {
    await referenceDb.$disconnect();
    await app.$disconnect();
    await atomic.onModuleDestroy();
  }
}

main().catch((error) => {
  const code = error && typeof error === 'object' && typeof (error as any).code === 'string' ? (error as any).code : undefined;
  const safeCode = code && /^[A-Z0-9_]{3,80}$/.test(code) ? code
    : error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : 'LIVE_ACCEPTANCE_FAILED';
  console.error(JSON.stringify({ event: 'atomic_sql_live_acceptance_failed', errorCode: safeCode }));
  process.exitCode = 1;
});

