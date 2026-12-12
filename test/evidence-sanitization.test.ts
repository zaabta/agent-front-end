import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { semanticQueryOutputSchema } from '../src/agent/tools/tool-registry.js';
import { renderSemanticResult, renderSqlResult } from '../src/agent/graph/answer-provider.js';

const external = { provider: 'openai' } as any;
const completedAssessment = { execution: 'completed', schema: 'valid', authorization: 'authorized', completeness: 'complete', intentSatisfied: true, answerVerified: 'verified', reason: 'test_fixture' };
function withSemanticContract(result: any, options: { operations?: string[]; dateRanges?: any[]; comparison?: any; periods?: any[]; comparisons?: any[] } = {}) {
  const query = result.query ?? {};
  const measures = query.measures ?? [];
  const dimensions = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map((time: any) => time.dimension)];
  return {
    ...result,
    analyticalIntent: {
      domain: measures[0]?.split('.')[0], operations: options.operations ?? ['aggregate'], measures, dimensions,
      filters: query.filters ?? [], dateRanges: options.dateRanges ?? [],
      ...(query.timeDimensions?.find((time: any) => time.granularity)?.granularity ? { granularity: query.timeDimensions.find((time: any) => time.granularity).granularity } : {}),
      grouping: query.dimensions ?? [],
      ...(query.order ? { sorting: { member: Object.keys(query.order)[0], direction: Object.values(query.order)[0] } } : {}),
      ...(query.limit ? { resultLimit: query.limit } : {}), ...(options.comparison ? { comparison: options.comparison } : {}),
      calculations: [], requiredEvidence: [...measures, ...dimensions],
    },
    analyticalResult: { periods: options.periods ?? [{ id: 'result', start: '', end: '', data: result.data ?? [], status: 'completed' }], comparisons: options.comparisons ?? [], evidenceAssessment: completedAssessment },
  };
}

function renderDeterministicAnswer(strategy: string, items: any[], privacy: any, message: string) {
  const item = items[0];
  const result = { name: item.toolId, result: item.data, outputSchema: item.outputSchema, classification: item.classification } as any;
  const text = strategy === 'sql-analytics'
    ? renderSqlResult(result, message, privacy)
    : renderSemanticResult(result, message, privacy);
  return text === undefined ? undefined : { claims: [{ text, evidenceIds: [item.id] }], outcome: 'success' as const };
}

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

test('Cube measure metadata preserves numeric strings as typed reversible evidence', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const schema = semanticQueryOutputSchema({
    annotation: { measures: { 'DailyReports.reportCount': { type: 'number' } } },
  });
  const protectedResult = privacy.protectEvidence(
    { data: [{ 'DailyReports.reportCount': '200000' }] },
    schema,
    { source: 'registered-tool', classification: 'AGGREGATE' },
  );
  assert.doesNotMatch(protectedResult, /200000/);
  assert.match(protectedResult, /⟦VALUE:NUMBER:/);
  const answer = `Total: ${JSON.parse(protectedResult).data[0]['DailyReports.reportCount']}`;
  assert.equal(privacy.restoreForAnswer(answer), 'Total: 200000');
  assert.deepEqual(
    privacy.restoreForTool(JSON.parse(protectedResult), schema),
    { data: [{ 'DailyReports.reportCount': 200000 }] },
  );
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

test('validated Cube query members provide numeric and time schemas when result annotations are omitted', () => {
  const schema = semanticQueryOutputSchema({ query: {
    measures: ['Metrics.total'], dimensions: ['Metrics.category'],
    timeDimensions: [{ dimension: 'Metrics.period' }],
  } });
  assert.deepEqual(schema.properties.data.items.properties, {
    'Metrics.total': { type: 'number' },
    'Metrics.category': { type: 'string' },
    'Metrics.period': { type: 'string', format: 'date-time' },
  });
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

test('SQL aggregate evidence is rendered locally when the external model only receives masked values', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const outputSchema = {
    type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {
      report_count: { type: 'integer', 'x-sitepilot-security': 'aggregate' },
    } } } },
  };
  const result = renderSqlResult({ name: 'sql_analytics', classification: 'AGGREGATE', outputSchema,
    result: { columns: [{ name: 'report_count', type: 'integer', classification: 'AGGREGATE' }], rows: [{ report_count: '200000' }], rowCount: 1, sqlReview: { decision: 'accept' }, execution: { status: 'completed' } } },
  'Toplam kaç günlük rapor var?', privacy);
  assert.match(result ?? '', /200\.000/);
  assert.match(result ?? '', /^Report Count:/);
  assert.doesNotMatch(result ?? '', /⟦VALUE:|\[REDACTED\]/);
  assert.ok(privacy.snapshotMetrics().maskedValueCount > 0);
  assert.equal(privacy.snapshotMetrics().unresolvedRequestReferenceCount, 0);
});

test('SQL renderer produces localized answers for valid empty results', () => {
  const outputSchema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {
    report_count: { type: 'integer', 'x-sitepilot-security': 'aggregate' },
  } } } } };
  const result = { name: 'sql_analytics', classification: 'AGGREGATE', outputSchema,
    result: { columns: [{ name: 'report_count', type: 'integer', classification: 'AGGREGATE' }], rows: [], rowCount: 0,
      sqlReview: { decision: 'accept' }, execution: { status: 'completed' } } } as any;
  const render = (message: string) => renderSqlResult(result, message, createPrivacyGateway());
  assert.match(render('How many reports matched?') ?? '', /No records matched the conditions/u);
  assert.match(render('كم عدد التقارير المطابقة؟') ?? '', /لم توجد سجلات تطابق الشروط/u);
  assert.match(render('Kaç rapor eşleşti?') ?? '', /eşleşen kayıt bulunamadı/u);
});

test('SQL renderer retains every validated column and handles nulls and malformed row shapes safely', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const outputSchema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {
    department_name: { type: 'string', title: 'Department' },
    hours: { type: 'number', title: 'Hours', 'x-sitepilot-precision': 2, 'x-sitepilot-security': 'aggregate' },
  } } } } };
  const answer = renderSqlResult({ name: 'sql_analytics', classification: 'AGGREGATE', outputSchema,
    result: { columns: [
      { name: 'department_name', type: 'string', classification: 'INTERNAL' },
      { name: 'hours', type: 'number', classification: 'AGGREGATE' },
    ], rows: [{ department_name: 'Operations', hours: '4.5' }, { department_name: 'Engineering', hours: null }], sqlReview: { decision: 'accept' }, execution: { status: 'completed' } },
  }, 'Show departments and hours', privacy);
  assert.match(answer ?? '', /1\. Department: Operations; Hours: 4\.50/);
  assert.match(answer ?? '', /2\. Department: Engineering; Hours: No value/);

  const malformed = renderSqlResult({ name: 'sql_analytics', classification: 'AGGREGATE', outputSchema,
    result: { columns: [{ name: 'hours', type: 'number', classification: 'AGGREGATE' }], rows: [{ other: 1 }], sqlReview: { decision: 'accept' }, execution: { status: 'completed' } },
  }, 'Show hours', privacy);
  assert.equal(malformed, undefined);

  const possiblyTruncated = renderSqlResult({ name: 'sql_analytics', classification: 'AGGREGATE', outputSchema,
    result: { columns: [{ name: 'hours', type: 'number', classification: 'AGGREGATE' }], rows: [{ hours: '4.5' }],
      sqlReview: { decision: 'accept' }, limitReached: true, execution: { status: 'completed' } },
  }, 'Show hours', privacy);
  assert.match(possiblyTruncated ?? '', /Hours: 4\.50/u);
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

test('semantic comparison answers use identified periods and backend-calculated values', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const result = withSemanticContract({
    data: [
      { 'FmMonthlyRecords.period': '2026-10-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1200.50' },
      { 'FmMonthlyRecords.period': '2026-11-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1350.75' },
    ],
    annotation: {
      measures: { 'FmMonthlyRecords.totalFmHours': { type: 'number', title: 'Fazla mesai saati', meta: { precision: 2 } } },
      dimensions: { 'FmMonthlyRecords.period': { type: 'time', title: 'Dönem' } },
    },
    query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{
      dimension: 'FmMonthlyRecords.period', compareDateRange: [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30']],
    }] },
    execution: { status: 'completed', rowCount: 2 },
  }, {
    operations: ['comparison', 'difference', 'percentage_change'],
    dateRanges: [{ id: 'oct', start: '2026-10-01', end: '2026-10-31' }, { id: 'nov', start: '2026-11-01', end: '2026-11-30' }],
    comparison: { baseline: 'oct', target: 'nov' },
    periods: [
      { id: 'oct', start: '2026-10-01', end: '2026-10-31', status: 'completed', data: [{ 'FmMonthlyRecords.period': '2026-10-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1200.50' }] },
      { id: 'nov', start: '2026-11-01', end: '2026-11-30', status: 'completed', data: [{ 'FmMonthlyRecords.period': '2026-11-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1350.75' }] },
    ],
    comparisons: [{ period: 'oct->nov', measure: 'FmMonthlyRecords.totalFmHours', unit: 'hours', difference: '150.25', percentageChange: '12.52079075' }],
  });
  const outputSchema = semanticQueryOutputSchema(result);
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T1', type: 'registered-tool', scope: { tenantId: 'tenant-a', userId: 'user-a' },
    requestId: 'request-a', toolId: 'semantic_query', data: result, outputSchema, classification: 'AGGREGATE',
  }], privacy, 'Ekim ve Kasım 2026 fazla mesai saatlerini karşılaştır.');
  assert.ok(answer);
  const protectedText = answer!.claims.map((claim) => claim.text).join('\n');
  assert.match(protectedText, /Fazla mesai saati/);
  assert.match(protectedText, /Ekim 2026 \/ Kasım 2026\): 1\.200,50 \/ 1\.350,75/);
  assert.match(protectedText, /fark: 150,25 \(12,52%\)/);
  assert.doesNotMatch(protectedText, /⟦VALUE:|\|/);
});

test('Cube calendar buckets preserve their stated calendar date across timezone offsets and granularities', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  for (const [granularity, timestamp, expected] of [
    ['month', '2026-10-01T00:00:00+03:00', /Ekim 2026/u],
    ['month', '2026-10-01T00:00:00Z', /Ekim 2026/u],
    ['day', '2026-11-01T00:00:00+03:00', /1 Kasım 2026/u],
    ['quarter', '2026-10-01T00:00:00+03:00', /4\. çeyrek 2026/u],
    ['year', '2027-01-01T00:00:00+03:00', /2027/u],
  ] as const) {
    const result = withSemanticContract({
      data: [{ 'FmMonthlyRecords.period': timestamp, 'FmMonthlyRecords.totalFmHours': '1' }],
      query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{ dimension: 'FmMonthlyRecords.period', granularity }] },
      execution: { status: 'completed' },
    });
    const answer = renderDeterministicAnswer('semantic-analytics-table', [{
      id: 'T-date', type: 'registered-tool', scope: { tenantId: 'tenant-a' }, requestId: 'request-date',
      toolId: 'semantic_query', data: result, outputSchema: semanticQueryOutputSchema(result), classification: 'AGGREGATE',
    }], privacy, 'Bu dönemleri karşılaştır.');
    assert.match(answer!.claims[0]!.text, expected);
  }
});

test('comparison labels and change direction follow requested periods, not Cube row order', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const ranges = [['2026-11-01', '2026-11-30'], ['2026-10-01', '2026-10-31']];
  const result = withSemanticContract({
    data: [
      { 'FmMonthlyRecords.period': '2026-09-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '373087.50' },
      { 'FmMonthlyRecords.period': '2026-10-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '376787.50' },
    ],
    annotation: { measures: { 'FmMonthlyRecords.totalFmHours': { type: 'number', title: 'Fazla mesai saati', meta: { precision: 2 } } } },
    query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{ dimension: 'FmMonthlyRecords.period', granularity: 'month', compareDateRange: ranges }] },
    execution: { status: 'completed' },
  }, {
    operations: ['comparison', 'difference', 'percentage_change'],
    dateRanges: [{ id: 'nov', start: '2026-11-01', end: '2026-11-30' }, { id: 'oct', start: '2026-10-01', end: '2026-10-31' }],
    comparison: { baseline: 'nov', target: 'oct' },
    periods: [
      { id: 'nov', start: '2026-11-01', end: '2026-11-30', status: 'completed', data: [{ 'FmMonthlyRecords.period': '2026-11-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '376787.50' }] },
      { id: 'oct', start: '2026-10-01', end: '2026-10-31', status: 'completed', data: [{ 'FmMonthlyRecords.period': '2026-10-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '373087.50' }] },
    ],
    comparisons: [{ period: 'nov->oct', measure: 'FmMonthlyRecords.totalFmHours', unit: 'hours', difference: '-3700.00', percentageChange: '-0.98197714' }],
  });
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T-reversed', type: 'registered-tool', scope: { tenantId: 'tenant-a' }, requestId: 'request-reversed',
    toolId: 'semantic_query', data: result, outputSchema: semanticQueryOutputSchema(result), classification: 'AGGREGATE',
  }], privacy, 'Dönemleri karşılaştır.');
  const text = answer!.claims[0]!.text;
  assert.ok(text.indexOf('Kasım 2026') < text.indexOf('Ekim 2026'));
  assert.match(text, /fark: -3\.700,00 \(-0,98%\)/u);
});

test('semantic rankings render concise ordered summaries with metric titles', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const result = withSemanticContract({
    data: [
      { 'FmMonthlyRecords.department': 'REAKTÖR 4', 'FmMonthlyRecords.totalFmHours': '9498.92' },
      { 'FmMonthlyRecords.department': 'REAKTÖR 2', 'FmMonthlyRecords.totalFmHours': '9494.32' },
    ],
    annotation: { measures: { 'FmMonthlyRecords.totalFmHours': { type: 'number', title: 'Fazla mesai saati', meta: { precision: 2 } } } },
    query: { measures: ['FmMonthlyRecords.totalFmHours'], dimensions: ['FmMonthlyRecords.department'], order: { 'FmMonthlyRecords.totalFmHours': 'desc' } },
    execution: { status: 'completed', rowCount: 2 },
  }, { operations: ['ranking'] });
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T2', type: 'registered-tool', scope: { tenantId: 'tenant-a', userId: 'user-a' },
    requestId: 'request-b', toolId: 'semantic_query', data: result,
    outputSchema: semanticQueryOutputSchema(result), classification: 'AGGREGATE',
  }], privacy, 'En fazla mesai yapan departmanları sıralar mısın?');
  assert.match(answer!.claims[0]!.text, /^Fazla mesai saati değerine göre sıralama: 1\. REAKTÖR 4 — 9\.498,92; 2\. REAKTÖR 2 — 9\.494,32\.$/);
});
