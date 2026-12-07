import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { semanticQueryOutputSchema } from '../src/agent/tools/tool-registry.js';
import { assessSemanticQueryEvidence, renderDeterministicAnswer } from '../src/agent/graph/answer-strategies.js';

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
    { credential: 'classified_secret_fixture' },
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

test('semantic comparison answers are readable, localized, and calculated from restored backend values', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const result = {
    data: [
      { 'FmMonthlyRecords.period': '2026-10-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1200.50' },
      { 'FmMonthlyRecords.period': '2026-11-01T00:00:00.000Z', 'FmMonthlyRecords.totalFmHours': '1350.75' },
    ],
    annotation: {
      measures: { 'FmMonthlyRecords.totalFmHours': { type: 'number', title: 'Fazla mesai saati' } },
      dimensions: { 'FmMonthlyRecords.period': { type: 'time', title: 'Dönem' } },
    },
    query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{
      dimension: 'FmMonthlyRecords.period', compareDateRange: [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30']],
    }] },
    execution: { status: 'completed', rowCount: 2 },
  };
  const outputSchema = semanticQueryOutputSchema(result);
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T1', type: 'registered-tool', scope: { tenantId: 'tenant-a', userId: 'user-a' },
    requestId: 'request-a', toolId: 'semantic_query', data: result, outputSchema, classification: 'AGGREGATE',
  }], privacy, 'Ekim ve Kasım 2026 fazla mesai saatlerini karşılaştır.');
  assert.ok(answer);
  const protectedText = answer!.claims.map((claim) => claim.text).join('\n');
  assert.match(protectedText, /Fazla mesai saati/);
  assert.match(protectedText, /Ekim 2026: 1\.200,50/);
  assert.match(protectedText, /Kasım 2026: 1\.350,75/);
  assert.match(protectedText, /fark: \+150,25 \(\+12,52%\)/);
  assert.doesNotMatch(protectedText, /⟦VALUE:|\|/);
});

test('Cube calendar buckets preserve their stated calendar date across timezone offsets and granularities', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  for (const [granularity, timestamp, expected] of [
    ['month', '2026-10-01T00:00:00+03:00', /Ekim 2026/u],
    ['month', '2026-10-01T00:00:00Z', /Ekim 2026/u],
    ['day', '2026-11-01T00:00:00+03:00', /1 Kasım 2026/u],
    ['year', '2027-01-01T00:00:00+03:00', /2027/u],
  ] as const) {
    const result = {
      data: [{ 'FmMonthlyRecords.period': timestamp, 'FmMonthlyRecords.totalFmHours': '1' }],
      query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{ dimension: 'FmMonthlyRecords.period', granularity }] },
      execution: { status: 'completed' },
    };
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
  const result = {
    data: [
      { 'FmMonthlyRecords.period': '2026-09-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '373087.50' },
      { 'FmMonthlyRecords.period': '2026-10-01T00:00:00+03:00', 'FmMonthlyRecords.totalFmHours': '376787.50' },
    ],
    query: { measures: ['FmMonthlyRecords.totalFmHours'], timeDimensions: [{ dimension: 'FmMonthlyRecords.period', granularity: 'month', compareDateRange: ranges }] },
    execution: { status: 'completed' },
  };
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T-reversed', type: 'registered-tool', scope: { tenantId: 'tenant-a' }, requestId: 'request-reversed',
    toolId: 'semantic_query', data: result, outputSchema: semanticQueryOutputSchema(result), classification: 'AGGREGATE',
  }], privacy, 'Dönemleri karşılaştır.');
  const text = answer!.claims[0]!.text;
  assert.ok(text.indexOf('Kasım 2026: 376.787,50') < text.indexOf('Ekim 2026: 373.087,50'));
  assert.match(text, /fark: -3\.700,00 \(-0,98%\)/u);
});

test('semantic completeness requires schema-backed query members and returned values', () => {
  const query = { measures: ['DailyReports.reportCount'] };
  const schema = semanticQueryOutputSchema({ query });
  assert.deepEqual(assessSemanticQueryEvidence({
    query, data: [{ 'DailyReports.reportCount': '200000' }], execution: { status: 'completed' },
  }, schema), { sufficient: true, reason: 'validated_query_members_present_in_result' });
  assert.deepEqual(assessSemanticQueryEvidence({
    query, data: [{ unrelated: '200000' }], execution: { status: 'completed' },
  }, schema), { sufficient: false, reason: 'query_member_missing_from_result' });
  assert.deepEqual(assessSemanticQueryEvidence({
    query, data: [], execution: { status: 'completed' },
  }, schema), { sufficient: false, reason: 'no_result_rows' });
  const timeQuery = { measures: ['DailyReports.reportCount'], timeDimensions: [{ dimension: 'DailyReports.reportDate', granularity: 'month' }] };
  const timeSchema = semanticQueryOutputSchema({ query: timeQuery });
  assert.deepEqual(assessSemanticQueryEvidence({
    query: timeQuery,
    data: [{ 'DailyReports.reportCount': '2', 'DailyReports.reportDate.month': '2026-10-01T00:00:00+03:00' }],
    execution: { status: 'completed' },
  }, timeSchema), { sufficient: true, reason: 'validated_query_members_present_in_result' });
});

test('semantic rankings render concise ordered summaries with metric titles', () => {
  const privacy = createPrivacyGateway();
  privacy.setDestination(external);
  const result = {
    data: [
      { 'FmMonthlyRecords.department': 'REAKTÖR 4', 'FmMonthlyRecords.totalFmHours': '9498.92' },
      { 'FmMonthlyRecords.department': 'REAKTÖR 2', 'FmMonthlyRecords.totalFmHours': '9494.32' },
    ],
    annotation: { measures: { 'FmMonthlyRecords.totalFmHours': { type: 'number', title: 'Fazla mesai saati' } } },
    query: { measures: ['FmMonthlyRecords.totalFmHours'], dimensions: ['FmMonthlyRecords.department'], order: { 'FmMonthlyRecords.totalFmHours': 'desc' } },
    execution: { status: 'completed', rowCount: 2 },
  };
  const answer = renderDeterministicAnswer('semantic-analytics-table', [{
    id: 'T2', type: 'registered-tool', scope: { tenantId: 'tenant-a', userId: 'user-a' },
    requestId: 'request-b', toolId: 'semantic_query', data: result,
    outputSchema: semanticQueryOutputSchema(result), classification: 'AGGREGATE',
  }], privacy, 'En fazla mesai yapan departmanlar hangileri?');
  assert.match(answer!.claims[0]!.text, /^Fazla mesai saati değerine göre sıralama: 1\. REAKTÖR 4 — 9\.498,92; 2\. REAKTÖR 2 — 9\.494,32\.$/);
});
