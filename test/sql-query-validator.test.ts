import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAtomicSqlStructure, getApprovedSqlRelationships, getAtomicSqlCapabilities, validateAtomicSql, type SqlSchema } from '../src/agent/semantic/sql-query-validator.js';

const schema: SqlSchema = {
  'report_assistant.reports': {
    columns: {
      id: { type: 'text', classification: 'PERSONAL', selectable: false },
      report_date: { type: 'date', classification: 'INTERNAL', selectable: true },
      actual_manday: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
      actual_quantity: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
      unit: { type: 'text', classification: 'INTERNAL', selectable: true },
    }
  },
  'public.daily_reports': {
    columns: {
      id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
      department_id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    }
  },
  'public.departments': {
    columns: {
      id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
      name: { type: 'text', classification: 'INTERNAL', selectable: true },
    }
  },
  'public.fm_monthly_records': {
    columns: {
      id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
      personnel_id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
      year: { type: 'integer', classification: 'INTERNAL', selectable: true },
      month: { type: 'integer', classification: 'INTERNAL', selectable: true },
      limit_status: { type: 'text', classification: 'INTERNAL', selectable: true },
      total_fm_hours: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    }
  },
  'public.personnel': {
    columns: {
      id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
      is_active: { type: 'boolean', classification: 'INTERNAL', selectable: true },
    }
  },
};

const validate = (sql: string, parameters: Array<string | null> = [], relationships = getApprovedSqlRelationships()) =>
  validateAtomicSql(sql, parameters, schema, relationships);

test('accepts safe parameterized aggregates, CTEs, and verified joins', async () => {
  const result = await validate(`WITH monthly AS (
    SELECT f.year AS year, sum(f.total_fm_hours) AS hours
    FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id
    WHERE f.year = $1::integer AND p.is_active = $2::boolean
    GROUP BY f.year
  ) SELECT m.year AS year, m.hours AS hours FROM monthly m ORDER BY m.year LIMIT 20`, ['2026', 'true']);
  assert.deepEqual(result.columns.map(({ name }) => name), ['year', 'hours']);
  assert.equal(result.columns[1]?.classification, 'AGGREGATE');
  assert.equal(result.limit, 20);
  assert.equal(result.hasOrdering, true);
});

test('result ordering is exposed for Top-N intent checks', async () => {
  const ranked = await validate('SELECT d.name AS department FROM public.departments d ORDER BY d.name LIMIT 10');
  const bounded = await validate('SELECT d.name AS department FROM public.departments d LIMIT 10');
  assert.equal(ranked.hasOrdering, true);
  assert.equal(bounded.hasOrdering, false);
});

test('rejects multiple statements, DML CTEs, unapproved relations, and unsafe joins', async () => {
  await assert.rejects(validate('SELECT count(*) AS n FROM public.departments d LIMIT 1; SELECT 1'), { code: 'SQL_SINGLE_SELECT_REQUIRED' });
  await assert.rejects(validate('WITH changed AS (DELETE FROM public.daily_reports RETURNING id) SELECT count(*) AS n FROM changed LIMIT 1'), { code: 'SQL_CTE_MUST_BE_SELECT' });
  await assert.rejects(validate('SELECT count(*) AS n FROM pg_catalog.pg_class c LIMIT 1'), { code: 'SQL_SCHEMA_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT count(*) AS n FROM public.fm_monthly_records f JOIN public.personnel p ON f.id = p.id LIMIT 1'), { code: 'SQL_JOIN_RELATIONSHIP_NOT_VERIFIED' });
  const query = 'SELECT sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id LIMIT 1';
  await assert.rejects(validate(query, [], []), { code: 'SQL_JOIN_RELATIONSHIP_NOT_VERIFIED' });
  assert.equal((await validate(query, [], getApprovedSqlRelationships())).columns[0]?.classification, 'AGGREGATE');
});

test('distinguishes unqualified, unapproved, and unavailable physical relations while allowing unqualified CTEs', async () => {
  await assert.rejects(validate('SELECT count(*) AS n FROM fm_monthly_records f LIMIT 1'), { code: 'SQL_SCHEMA_REQUIRED' });
  await assert.rejects(validate('SELECT count(*) AS n FROM public.unknown_relation r LIMIT 1'), { code: 'SQL_RELATION_NOT_ALLOWED' });
  const catalogWithoutFm = Object.fromEntries(Object.entries(schema).filter(([name]) => name !== 'public.fm_monthly_records'));
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.fm_monthly_records f LIMIT 1', [], catalogWithoutFm),
    { code: 'SQL_RELATION_NOT_IN_CATALOG' });
  const cte = await validate('WITH totals AS (SELECT count(*) AS n FROM public.fm_monthly_records f) SELECT t.n AS n FROM totals t LIMIT 1');
  assert.equal(cte.columns[0]?.name, 'n');
});

test('preserves date and timestamp formats in validated SQL projections', async () => {
  const date = await validate('SELECT r.report_date AS report_date FROM report_assistant.reports r LIMIT 1');
  assert.equal(date.columns[0]?.format, 'date');
  const timestamp = await validate('SELECT date_trunc($1, r.report_date) AS month_start FROM report_assistant.reports r LIMIT 1', ['month']);
  assert.equal(timestamp.columns[0]?.format, 'date-time');
});

test('allows only the declared report-view UUID-to-text join and direction', async () => {
  const reportJoin = `SELECT r.report_date AS report_date
    FROM report_assistant.reports r
    LEFT JOIN public.daily_reports d ON d.id::text = r.id
    LIMIT 10`;
  const result = await validate(reportJoin);
  assert.deepEqual(result.columns.map(({ name }) => name), ['report_date']);

  await assert.rejects(validate(`SELECT r.report_date AS report_date
    FROM public.daily_reports d
    LEFT JOIN report_assistant.reports r ON d.id::text = r.id
    LIMIT 10`), { code: 'SQL_JOIN_CARDINALITY_NOT_SAFE' });
  await assert.rejects(validate(`SELECT r.report_date AS report_date
    FROM report_assistant.reports r
    LEFT JOIN public.daily_reports d ON r.id::text = d.id
    LIMIT 10`), { code: 'SQL_JOIN_PREDICATE_NOT_ALLOWED' });
  await assert.rejects(validate(`SELECT r.report_date AS report_date
    FROM report_assistant.reports r
    LEFT JOIN public.daily_reports d USING (id)
    LIMIT 10`), { code: 'SQL_JOIN_PREDICATE_NOT_ALLOWED' });
});

test('preserves privacy boundaries for protected identifiers', async () => {
  await assert.rejects(validate('SELECT f.personnel_id AS person_id FROM public.fm_monthly_records f LIMIT 1'), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validate('SELECT count(*) AS people FROM public.fm_monthly_records f WHERE f.personnel_id = $1 LIMIT 1', ['x']), { code: 'SQL_PERSONAL_FILTER_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT f.year AS year, count(*) AS people FROM public.fm_monthly_records f GROUP BY f.personnel_id, f.year LIMIT 10'), { code: 'SQL_PERSONAL_GROUPING_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT count(*) AS people FROM public.fm_monthly_records f ORDER BY f.personnel_id LIMIT 1'), { code: 'SQL_PERSONAL_SORT_NOT_ALLOWED' });
  const count = await validate('SELECT count(DISTINCT f.personnel_id) AS employees FROM public.fm_monthly_records f LIMIT 1');
  assert.equal(count.columns[0]?.classification, 'AGGREGATE');
});

test('blocks unsafe functions, literals, wildcards, casts, and window references to personal data', async () => {
  await assert.rejects(validate('SELECT pg_sleep($1) AS result FROM public.departments d LIMIT 1', ['10']), { code: 'SQL_FUNCTION_NOT_ALLOWED' });
  await assert.rejects(validate("SELECT d.name AS name FROM public.departments d WHERE d.name = 'ops' LIMIT 1"), (error: any) =>
    error.code === 'SQL_LITERAL_NOT_ALLOWED' && error.astNodeType === 'A_Const' && typeof error.fieldPath === 'string');
  await assert.rejects(validate('SELECT d.* AS row_data FROM public.departments d LIMIT 1'), { code: 'SQL_WILDCARD_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT d.name::regclass AS name FROM public.departments d LIMIT 1'), { code: 'SQL_CAST_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT row_number() OVER (PARTITION BY f.personnel_id ORDER BY f.year) AS rank FROM public.fm_monthly_records f LIMIT 10'), { code: 'SQL_PERSONAL_GROUPING_NOT_ALLOWED' });
  const window = await validate('SELECT row_number() OVER (ORDER BY f.year) AS rank FROM public.fm_monthly_records f LIMIT 10');
  assert.equal(window.columns[0]?.type, 'integer');
});

test('requires contiguous bound parameters, bounded results, and explicit aliases', async () => {
  await assert.rejects(validate('SELECT d.name AS name FROM public.departments d WHERE d.name = $1 LIMIT 1'), { code: 'SQL_PARAMETER_REFERENCE_INVALID' });
  await assert.rejects(validate('SELECT d.name AS name FROM public.departments d WHERE d.name = $2 LIMIT 1', ['ops', 'dep']), { code: 'SQL_PARAMETER_COUNT_MISMATCH' });
  await assert.rejects(validate('SELECT d.name AS name FROM public.departments d LIMIT 101'), { code: 'SQL_RESULT_LIMIT_INVALID' });
  await assert.rejects(validate('SELECT d.name AS name FROM public.departments d'), { code: 'SQL_RESULT_LIMIT_REQUIRED' });
  await assert.rejects(validate('SELECT count(*) FROM public.daily_reports d LIMIT 1'), { code: 'SQL_OUTPUT_ALIAS_REQUIRED' });
});

test('reports SQL structure without parameter values', async () => {
  const structure = await describeAtomicSqlStructure('WITH totals AS (SELECT sum(f.total_fm_hours) AS total FROM public.fm_monthly_records f WHERE f.year = $1::integer) SELECT t.total AS result FROM totals t LIMIT 1');
  if ('parseFailed' in structure) assert.fail('query structure parsing should succeed');
  assert.deepEqual(structure.relations, ['public.fm_monthly_records']);
  assert.deepEqual(structure.columns, ['total_fm_hours', 'year']);
  assert.equal(structure.unapprovedRelationCount, 0);
  assert.deepEqual(structure.casts, ['int4']);
  assert.deepEqual(getAtomicSqlCapabilities([]).relationships, []);
});
