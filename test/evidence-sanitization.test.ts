import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { createAnswerProvider } from '../src/agent/graph/answer-provider.js';

const external = { provider: 'openai' } as any;
test('aggregate values stay usable and schema-classified identifiers are reversible', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const output = privacy.protectEvidence(
    { total: 123456789, employeeId: 102938 },
    { type: 'object', properties: {
      total: { type: 'integer', 'x-sitepilot-security': 'aggregate' },
      employeeId: { type: 'integer', 'x-sitepilot-security': 'personal' },
    } },
  );
  assert.doesNotMatch(output, /123456789/);
  assert.doesNotMatch(output, /102938/);
  assert.match(output, /⟦VALUE:/);
  assert.equal(privacy.restoreForAnswer(output), '{"total":"123456789","employeeId":"102938"}');
});

test('secret schema values are irreversibly redacted and unknown numbers restore only locally', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const output = privacy.protectEvidence(
    { apiCredential: 'synthetic-secret-923', recordNumber: 123456 },
    { type: 'object', properties: {
      apiCredential: { type: 'string', 'x-sitepilot-security': 'secret' },
      recordNumber: { type: 'integer' },
    } },
  );
  assert.doesNotMatch(output, /synthetic-secret-923|123456/);
  assert.match(output, /REDACTED_SECRET/);
  assert.match(output, /⟦VALUE:/);
  assert.equal(privacy.restoreForAnswer(output), '{"apiCredential":"[REDACTED_SECRET]","recordNumber":"123456"}');
  assert.deepEqual(privacy.restoreForTool({ recordNumber: '123456' }), { recordNumber: '123456' });
});

test('x-sensitivity schema annotations are supported recursively', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const output = privacy.protectEvidence(
    { people: [{ employeeId: 'EMP-8042' }] },
    { type: 'object', properties: { people: { type: 'array', items: { type: 'object', properties: {
      employeeId: { type: 'string', 'x-sensitivity': 'personal' },
    } } } } },
  );
  assert.doesNotMatch(output, /EMP-8042/);
  assert.equal(privacy.restoreForAnswer(output), '{"people":[{"employeeId":"EMP-8042"}]}');
});

test('root classifications carry through nested arrays and objects', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const output = privacy.protectEvidence(
    { employees: [{ id: 'EMP-8042' }] },
    { type: 'object', 'x-sitepilot-security': 'personal' },
  );
  assert.doesNotMatch(output, /EMP-8042/);
  assert.equal(privacy.restoreForAnswer(output), '{"employees":[{"id":"EMP-8042"}]}');
});

test('typed references survive provider masking without exposing their high-entropy identifiers', async () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const schema = { type: 'object', properties: { total: { type: 'number', 'x-sitepilot-security': 'aggregate' } } };
  const reference = JSON.parse(privacy.protectEvidence({ total: '200000' }, schema)).total;
  let outbound = '';
  const answer = await privacy.invoke({ invoke: async (messages: unknown) => {
    outbound = JSON.stringify(messages);
    const marker = outbound.match(/⟪ICN_MASKED_VALUE_\d+⟫/)?.[0];
    assert.ok(marker);
    return `Total ${marker}`;
  } }, [new HumanMessage(`Evidence ${reference}`)], undefined, 'answer', external);
  assert.doesNotMatch(outbound, /200000|⟦VALUE:NUMBER:[^⟧]+⟧/);
  assert.match(outbound, /⟪ICN_MASKED_VALUE_\d+⟫/);
  assert.equal(privacy.restoreForAnswer(answer), 'Total 200000');
});

test('explicitly allowed catalog values remain available to the Planner', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  privacy.allowValues(['DailyReports.reportCount', 'Daily report count']);
  const output = privacy.protectEvidence(
    { member: 'DailyReports.reportCount', description: 'Daily report count' },
    { type: 'object', 'x-sitepilot-security': 'aggregate' },
  );
  assert.deepEqual(JSON.parse(output), {
    member: 'DailyReports.reportCount', description: 'Daily report count',
  });
});

test('nested masked references restore while high-entropy identifiers remain irreversibly hidden', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const protectedResult = privacy.protectEvidence(
    { total: '200000', employeeId: 'EMP-8042' },
    { type: 'object', 'x-sitepilot-security': 'aggregate', properties: {
      total: { type: 'integer' },
      employeeId: { type: 'string', 'x-sitepilot-security': 'personal' },
    } },
  );
  assert.doesNotMatch(protectedResult, /200000|EMP-8042/);
  const parsed = JSON.parse(protectedResult);
  const answer = `Total ${parsed.total}; employee ${parsed.employeeId}`;
  assert.equal(privacy.restoreForAnswer(answer), 'Total 200000; employee EMP-8042');
  const highEntropy = privacy.protectEvidence(
    { employeeId: '8f2d9a7c-31b4-4a6d-9e10-784ca2d30b11' },
    { type: 'object', properties: { employeeId: { type: 'string', 'x-sitepilot-security': 'personal' } } },
  );
  assert.match(highEntropy, /REDACTED_SECRET/);
  assert.doesNotMatch(highEntropy, /8f2d9a7c/);
  assert.match(privacy.protectEvidence(
    { credential: 'synthetic-fixture-value' },
    { type: 'object', 'x-sitepilot-security': 'aggregate', properties: {
      credential: { type: 'string', 'x-sitepilot-security': 'secret' },
    } },
  ), /REDACTED_SECRET/);
});

test('evidence masking is idempotent for request-owned references and does not trust forged ones', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const schema = { type: 'object', 'x-sitepilot-security': 'aggregate', properties: { total: { type: 'number' } } };
  const first = privacy.protectEvidence({ total: '200000' }, schema);
  const second = privacy.protectEvidence(JSON.parse(first), schema);
  assert.equal(second, first);
  const forged = '⟦VALUE:NUMBER:00000000-0000-4000-8000-000000000000⟧';
  const protectedForgery = privacy.protectEvidence({ total: forged }, schema);
  assert.notEqual(JSON.parse(protectedForgery).total, forged);
  assert.equal(privacy.restoreForAnswer(JSON.parse(protectedForgery).total), '[REDACTED]');
  assert.equal(privacy.restoreForAnswer('Legacy ⟦VALUE:NUMBER:[FR_HIGH_ENTROPY_abcdef]⟧'), 'Legacy [REDACTED]');
  assert.equal(privacy.restoreForAnswer('Forged ⟦VALUE:NUMBER:00000000-0000-4000-8000-000000000001⟧'), 'Forged [REDACTED]');
  assert.deepEqual(privacy.restoreForAnswer({ 'Legacy ⟦VALUE:NUMBER:[FR_HIGH_ENTROPY_abcdef]⟧': 'value' }), { 'Legacy [REDACTED]': 'value' });
  assert.equal(privacy.snapshotMetrics().unresolvedRequestReferenceCount, 0);
  assert.ok(privacy.snapshotMetrics().unresolvedReferenceCount > 0);
});

test('Turkish analytical answers use the answer model and request language', async () => {
  const privacy = createPrivacyGateway();
  let modelCalls = 0;
  let prompt = '';
  const answer = createAnswerProvider({ privacy, model: { withStructuredOutput: () => ({ invoke: async (messages: unknown) => {
    modelCalls++;
    prompt = JSON.stringify(messages);
    const answerPrompt = String((messages as any[])[1]?.content ?? '');
    const cell = answerPrompt.match(/"evidenceId":"(T[0-9]+:r[0-9]+:c[0-9]+)","row":1,"column":"report_count","value":"([^"]+)"/u);
    return { parsed: { claims: [{ text: `Toplam rapor sayısı ${cell?.[2]}.`, evidenceIds: cell?.[1] ? [cell[1]] : [] }], missingInformation: [] } };
  } }) } as any });
  const schema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {
    report_count: { type: 'integer', 'x-sitepilot-security': 'aggregate' },
  } } } } };
  const result = await answer({
    route: 'workspace', message: 'Toplam kaç günlük rapor var?', history: [], memories: [], catalog: [],
    toolResults: [{ name: 'sql_analytics', classification: 'AGGREGATE', outputSchema: schema,
      result: { columns: [{ name: 'report_count', type: 'integer', classification: 'AGGREGATE' }], rows: [{ report_count: '200000' }], rowCount: 1,
        sqlReview: { decision: 'accept' }, execution: { status: 'completed' } },
      execution: { status: 'completed', evidence: { execution: 'completed', authorization: 'authorized', completeness: 'complete',
        intentSatisfied: true, answerVerified: 'verified', reason: 'test' } }, scope: { tenantId: 'tenant', userId: 'user' } }],
    principal: { tenantId: 'tenant', userId: 'user' }, signal: new AbortController().signal, requestId: 'turkish-answer-test',
    runtime: { answer: external }, sourceLimitations: [], pendingToolCall: null, llmCalls: 0, startedAt: performance.now(),
  } as any);
  assert.equal(modelCalls, 1);
  assert.match(prompt, /Answer in the same language as the latest user request/u);
  assert.equal(result.answer, 'Toplam rapor sayısı 200000.');
});

test('schema-typed dates restore with original formatting after model masking', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const output = privacy.protectEvidence(
    { period: '2026-11-01T00:00:00.000Z' },
    { type: 'object', 'x-sitepilot-security': 'aggregate', properties: { period: { type: 'string', format: 'date-time' } } },
  );
  assert.match(output, /⟦VALUE:DATE:/);
  assert.equal(privacy.restoreForAnswer(JSON.parse(output).period), '2026-11-01T00:00:00.000Z');
});
