import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAtomicSqlStructure, getApprovedSqlRelationships, getAtomicSqlCapabilities, validateAtomicSql, type MetricAggregation, type SqlSchema } from '../src/agent/semantic/sql-query-validator.js';

const schema: SqlSchema = {
  'report_assistant.reports': { columns: {
    id: { type: 'text', classification: 'PERSONAL', selectable: false },
    report_date: { type: 'date', classification: 'INTERNAL', selectable: true },
    actual_manday: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    actual_quantity: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    unit: { type: 'text', classification: 'INTERNAL', selectable: true },
  } },
  'public.daily_reports': { columns: {
    id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    department_id: { type: 'uuid', classification: 'INTERNAL', selectable: false },
  } },
  'public.departments': { columns: {
    id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    name: { type: 'text', classification: 'INTERNAL', selectable: true },
  } },
  'public.fm_monthly_records': { columns: {
    id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    personnel_id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    year: { type: 'integer', classification: 'INTERNAL', selectable: true },
    month: { type: 'integer', classification: 'INTERNAL', selectable: true },
    excess_fm_hours: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    attendance_days: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    fm_record_count: { type: 'integer', classification: 'AGGREGATE', selectable: true },
    limit_status: { type: 'text', classification: 'INTERNAL', selectable: true },
    total_fm_hours: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
  } },
  'public.personnel': { columns: {
    id: { type: 'uuid', classification: 'PERSONAL', selectable: false },
    is_active: { type: 'boolean', classification: 'INTERNAL', selectable: true },
  } },
};

test('accepts parameterized aggregates, verified many-to-one joins, nested CTEs, subqueries, and ranking windows', async () => {
  const sql = `WITH monthly AS (
    SELECT f.year AS year, f.month AS month, sum(f.total_fm_hours) AS hours
    FROM public.fm_monthly_records f
    JOIN public.personnel p ON f.personnel_id = p.id
    WHERE f.year = $1::integer AND p.is_active = $2::boolean
    GROUP BY f.year, f.month
  ), totals AS (
    SELECT m.year AS year, m.month AS month, m.hours AS hours
    FROM (SELECT monthly.year AS year, monthly.month AS month, monthly.hours AS hours FROM monthly) m
  )
  SELECT t.year AS year, t.month AS month, t.hours AS hours,
    rank() OVER (ORDER BY t.hours DESC) AS rank
  FROM totals t ORDER BY rank LIMIT 20`;
  const result = await validateAtomicSql(sql, ['2026', 'true'], schema);
  assert.deepEqual(result.columns.map(({ name }) => name), ['year', 'month', 'hours', 'rank']);
  assert.equal(result.columns.find(({ name }) => name === 'hours')?.classification, 'AGGREGATE');
  assert.equal(result.columns.find(({ name }) => name === 'rank')?.type, 'integer');
});

test('accepts report count and date filtering with bound values', async () => {
  const result = await validateAtomicSql(
    'SELECT count(*) AS report_count FROM report_assistant.reports r WHERE r.report_date >= $1::date LIMIT 1',
    ['2026-11-01'], schema,
  );
  assert.equal(result.columns[0]?.type, 'integer');
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');
});

test('rejects SQL that does not project the required business measures', async () => {
  const requiredMeasure = 'public.fm_monthly_records.total_fm_hours';
  const result = await validateAtomicSql(
    'SELECT sum(f.total_fm_hours) AS total_hours FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [requiredMeasure],
  );
  assert.equal(result.columns[0]?.name, 'total_hours');
  await assert.rejects(validateAtomicSql(
    'SELECT count(*) AS people FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [requiredMeasure],
  ), { code: 'SQL_SEMANTIC_METRIC_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT sum(f.total_fm_hours) AS total_hours FROM public.fm_monthly_records f LIMIT 1',
    [], schema, ['public.fm_monthly_records.personnel_id'],
  ), { code: 'SQL_SEMANTIC_METRIC_MISMATCH' });
});

test('checks requested direct aggregate operations through CTE projections', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const requirements: MetricAggregation[] = [{ measure, operation: 'sum' }];
  const query = `WITH totals AS (
    SELECT sum(f.total_fm_hours) AS overtime FROM public.fm_monthly_records f
  ) SELECT t.overtime AS overtime FROM totals t LIMIT 1`;
  const result = await validateAtomicSql(query, [], schema, [measure], getApprovedSqlRelationships(), requirements);
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');

  await assert.rejects(validateAtomicSql(
    'SELECT avg(f.total_fm_hours) AS overtime FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [measure], getApprovedSqlRelationships(), requirements,
  ), { code: 'SQL_SEMANTIC_AGGREGATION_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT sum(f.total_fm_hours) AS overtime FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [], getApprovedSqlRelationships(), requirements,
  ), { code: 'SQL_SEMANTIC_AGGREGATION_MISMATCH' });
});

test('checks requested arithmetic over aggregates and refuses constant-only proofs', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const expression = {
    operator: '*',
    left: { operator: '/', left: { measure, operation: 'sum' }, right: { measure, operation: 'sum' } },
    right: { constant: '100' },
  } as const;
  const query = `SELECT (sum(f.total_fm_hours)::numeric /
    NULLIF(sum(f.total_fm_hours)::numeric, $1::numeric)) * $2::numeric AS share
    FROM public.fm_monthly_records f LIMIT 1`;
  const result = await validateAtomicSql(query, ['0', '100'], schema, [measure], getApprovedSqlRelationships(), [], [expression]);
  assert.equal(result.columns[0]?.name, 'share');
  const throughCte = await validateAtomicSql(`WITH total AS (
    SELECT sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f
  ) SELECT (t.hours::numeric / NULLIF(t.hours::numeric, $1::numeric)) * $2::numeric AS share
    FROM total t LIMIT 1`, ['0', '100'], schema, [measure], getApprovedSqlRelationships(), [], [expression]);
  assert.equal(throughCte.columns[0]?.name, 'share');

  await assert.rejects(validateAtomicSql(
    query, ['0', '99'], schema, [measure], getApprovedSqlRelationships(), [], [expression],
  ), { code: 'SQL_SEMANTIC_EXPRESSION_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT $1::numeric AS constant FROM public.fm_monthly_records f LIMIT 1', ['100'], schema, [], getApprovedSqlRelationships(), [], [{ constant: '100' }],
  ), { code: 'SQL_SEMANTIC_EXPRESSION_MISMATCH' });
});

test('checks metric dimensions before accepting compound expressions', async () => {
  const hours = 'public.fm_monthly_records.total_fm_hours';
  const excess = 'public.fm_monthly_records.excess_fm_hours';
  const days = 'public.fm_monthly_records.attendance_days';
  const expression = (left: string, right: string) => ({
    operator: '+' as const,
    left: { measure: left, operation: 'sum' as const },
    right: { measure: right, operation: 'sum' as const },
  });
  const sameUnit = expression(hours, excess);
  const accepted = await validateAtomicSql(
    'SELECT sum(f.total_fm_hours) + sum(f.excess_fm_hours) AS hours FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [hours, excess], getApprovedSqlRelationships(), [], [sameUnit],
  );
  assert.equal(accepted.columns[0]?.name, 'hours');

  await assert.rejects(validateAtomicSql(
    'SELECT sum(f.total_fm_hours) + sum(f.attendance_days) AS mixed FROM public.fm_monthly_records f LIMIT 1',
    [], schema, [hours, days], getApprovedSqlRelationships(), [], [expression(hours, days)],
  ), { code: 'SQL_SEMANTIC_UNIT_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT sum(f.fm_record_count) * $1::numeric AS scaled FROM public.fm_monthly_records f LIMIT 1',
    ['100'], schema, ['public.fm_monthly_records.fm_record_count'], getApprovedSqlRelationships(), [], [
      { operator: '*', left: { measure: 'public.fm_monthly_records.fm_record_count', operation: 'sum' }, right: { constant: '100' } },
    ],
  ), { code: 'SQL_SEMANTIC_UNIT_UNKNOWN' });
});

test('proves requested aggregation grains through safe nested CTEs', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const grain = { measure, stages: [
    { operation: 'sum', dimensions: ['public.fm_monthly_records.year', 'public.fm_monthly_records.month'] },
    { operation: 'sum', dimensions: ['public.fm_monthly_records.year'] },
  ] } as const;
  const query = `WITH monthly AS (
    SELECT f.year AS year, f.month AS month, sum(f.total_fm_hours) AS hours
    FROM public.fm_monthly_records f GROUP BY f.year, f.month
  ), annual AS (
    SELECT m.year AS year, sum(m.hours) AS hours FROM monthly m GROUP BY m.year
  ) SELECT a.year AS year, a.hours AS hours FROM annual a LIMIT 20`;
  const accepted = await validateAtomicSql(query, [], schema, [measure], getApprovedSqlRelationships(), [], [], [grain]);
  assert.deepEqual(accepted.columns.map(({ name }) => name), ['year', 'hours']);

  await assert.rejects(validateAtomicSql(
    query, [], schema, [measure], getApprovedSqlRelationships(), [], [], [{
      measure, stages: [grain.stages[0], { operation: 'avg', dimensions: ['public.fm_monthly_records.year'] }],
    }],
  ), { code: 'SQL_SEMANTIC_GRAIN_MISMATCH' });
});

test('proves only approved parameterized date-truncation grains on date columns', async () => {
  const measure = 'report_assistant.reports.actual_manday';
  const grain = { measure, stages: [{ operation: 'sum', dimensions: [
    'date_trunc:month:report_assistant.reports.report_date',
  ] }] } as const;
  const query = `WITH monthly AS (
    SELECT date_trunc($1::text, r.report_date::timestamp) AS period, sum(r.actual_manday) AS days
    FROM report_assistant.reports r
    GROUP BY date_trunc($1::text, r.report_date::timestamp)
  ) SELECT m.period AS period, m.days AS days FROM monthly m LIMIT 20`;
  const accepted = await validateAtomicSql(query, ['month'], schema, [measure], getApprovedSqlRelationships(), [], [], [grain]);
  assert.deepEqual(accepted.columns.map(({ name }) => name), ['period', 'days']);

  await assert.rejects(validateAtomicSql(
    query, ['week'], schema, [measure], getApprovedSqlRelationships(), [], [], [grain],
  ), { code: 'SQL_SEMANTIC_GRAIN_MISMATCH' });
});

test('requires the exact parameterized date range declared by the analytical plan', async () => {
  const period = {
    column: 'report_assistant.reports.report_date',
    start: '2026-10-01',
    endExclusive: '2026-11-01',
  };
  const query = `SELECT sum(r.actual_manday) AS days FROM report_assistant.reports r
    WHERE r.report_date >= $1::date AND r.report_date < $2::date LIMIT 1`;
  const accepted = await validateAtomicSql(query, [period.start, period.endExclusive], schema,
    ['report_assistant.reports.actual_manday'], getApprovedSqlRelationships(), [], [], [], [period]);
  assert.equal(accepted.columns[0]?.name, 'days');
  const throughCte = await validateAtomicSql(`WITH scoped AS (
    SELECT r.actual_manday AS days FROM report_assistant.reports r
    WHERE r.report_date >= $1::date AND r.report_date < $2::date
  ) SELECT sum(s.days) AS days FROM scoped s LIMIT 1`, [period.start, period.endExclusive], schema,
  ['report_assistant.reports.actual_manday'], getApprovedSqlRelationships(), [], [], [], [period]);
  assert.equal(throughCte.columns[0]?.name, 'days');

  await assert.rejects(validateAtomicSql(query, [period.start, '2026-12-01'], schema,
    ['report_assistant.reports.actual_manday'], getApprovedSqlRelationships(), [], [], [], [period]), {
    code: 'SQL_SEMANTIC_PERIOD_MISMATCH',
  });
  await assert.rejects(validateAtomicSql(query, ['2026-02-30', period.endExclusive], schema,
    ['report_assistant.reports.actual_manday'], getApprovedSqlRelationships(), [], [], [], [period]), {
    code: 'SQL_SEMANTIC_PERIOD_MISMATCH',
  });
  await assert.rejects(validateAtomicSql(
    'SELECT sum(r.actual_manday) AS days FROM report_assistant.reports r LIMIT 1', [], schema,
    ['report_assistant.reports.actual_manday'], getApprovedSqlRelationships(), [], [], [], [period],
  ), { code: 'SQL_SEMANTIC_PERIOD_MISMATCH' });
});

test('rejects aggregates sourced from the multiplied side of a verified join', async () => {
  const fanoutSchema: SqlSchema = {
    ...schema,
    'public.personnel': { columns: {
      ...schema['public.personnel']!.columns,
      billed_hours: { type: 'numeric', classification: 'AGGREGATE', selectable: true },
    } },
  };
  await assert.rejects(validateAtomicSql(
    'SELECT sum(p.billed_hours) AS hours FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id LIMIT 1',
    [], fanoutSchema,
  ), { code: 'SQL_SEMANTIC_GRAIN_FANOUT' });
});

test('accepts parameterized IN and BETWEEN, typed NULLIF arithmetic, and a bounded parameterized LIMIT', async () => {
  const result = await validateAtomicSql(
    `SELECT sum(f.total_fm_hours) / NULLIF($1::numeric, $2::numeric) AS ratio
     FROM public.fm_monthly_records f
     WHERE f.year IN ($3::integer, $4::integer) AND f.month BETWEEN $5::integer AND $6::integer
     LIMIT $7::integer`,
    ['100', '0', '2025', '2026', '1', '12', '25'], schema,
  );
  assert.equal(result.columns[0]?.type, 'number');
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');
  await assert.rejects(validateAtomicSql(
    'SELECT count(*) AS total FROM public.fm_monthly_records f WHERE f.year IN (2025, 2026) LIMIT 1', [], schema,
  ), { code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED' });
});

test('keeps unit-dependent quantity aggregates separated by unit or one bound unit filter', async () => {
  await assert.rejects(validateAtomicSql('SELECT sum(r.actual_quantity) AS quantity FROM report_assistant.reports r LIMIT 1', [], schema),
    { code: 'SQL_MEASURE_UNIT_SCOPE_REQUIRED' });
  await assert.rejects(validateAtomicSql('WITH per_unit AS (SELECT r.unit AS unit, sum(r.actual_quantity) AS quantity FROM report_assistant.reports r GROUP BY r.unit) SELECT sum(p.quantity) AS quantity FROM per_unit p LIMIT 1', [], schema),
    { code: 'SQL_MEASURE_UNIT_SCOPE_REQUIRED' });
  const grouped = await validateAtomicSql('SELECT r.unit AS unit, sum(r.actual_quantity) AS quantity FROM report_assistant.reports r GROUP BY r.unit LIMIT 20', [], schema);
  assert.equal(grouped.columns[1]?.classification, 'AGGREGATE');
  const filtered = await validateAtomicSql('SELECT sum(r.actual_quantity) AS quantity FROM report_assistant.reports r WHERE r.unit = $1 LIMIT 1', ['m3'], schema);
  assert.equal(filtered.columns[0]?.classification, 'AGGREGATE');
});

test('supports authorized statistical aggregates and enforces quantity units', async () => {
  const deviation = await validateAtomicSql(
    'SELECT stddev_pop(f.total_fm_hours) AS deviation FROM public.fm_monthly_records f LIMIT 1',
    [], schema,
  );
  assert.equal(deviation.columns[0]?.type, 'number');
  assert.equal(deviation.columns[0]?.classification, 'AGGREGATE');

  const correlation = await validateAtomicSql(
    'SELECT corr(f.total_fm_hours, f.year::numeric) AS correlation FROM public.fm_monthly_records f LIMIT 1',
    [], schema,
  );
  assert.equal(correlation.columns[0]?.type, 'number');
  assert.equal(correlation.columns[0]?.classification, 'AGGREGATE');

  await assert.rejects(validateAtomicSql(
    'SELECT variance(r.actual_quantity) AS variance FROM report_assistant.reports r LIMIT 1',
    [], schema,
  ), { code: 'SQL_MEASURE_UNIT_SCOPE_REQUIRED' });

  const byUnit = await validateAtomicSql(
    'SELECT r.unit AS unit, variance(r.actual_quantity) AS variance FROM report_assistant.reports r GROUP BY r.unit LIMIT 20',
    [], schema,
  );
  assert.equal(byUnit.columns[1]?.classification, 'AGGREGATE');
  assert.ok(getAtomicSqlCapabilities().functions.includes('corr'));
});

test('rejects multiple statements, DML CTEs, unapproved relations, and unapproved joins', async () => {
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.departments d LIMIT 1; SELECT 1', [], schema), { code: 'SQL_SINGLE_SELECT_REQUIRED' });
  await assert.rejects(validateAtomicSql('WITH changed AS (DELETE FROM public.daily_reports RETURNING id) SELECT count(*) AS n FROM changed LIMIT 1', [], schema), { code: 'SQL_CTE_MUST_BE_SELECT' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM pg_catalog.pg_class c LIMIT 1', [], schema), { code: 'SQL_SCHEMA_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.departments d UNION SELECT count(*) AS n FROM public.personnel p LIMIT 1', [], schema), { code: 'SQL_SELECT_OPERATION_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.fm_monthly_records f JOIN public.personnel p ON f.id = p.id LIMIT 1', [], schema), { code: 'SQL_JOIN_RELATIONSHIP_NOT_VERIFIED' });
});

test('rejects unsafe functions, literals, wildcards, unsafe casts, and final protected identifier disclosure', async () => {
  await assert.rejects(validateAtomicSql('SELECT pg_sleep($1) AS result FROM public.departments d LIMIT 1', ['10'], schema), { code: 'SQL_FUNCTION_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql("SELECT d.name AS name FROM public.departments d WHERE d.name = 'ops' LIMIT 1", [], schema), { code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT d.* AS row_data FROM public.departments d LIMIT 1', [], schema), { code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT d.name::regclass AS name FROM public.departments d LIMIT 1', [], schema), { code: 'SQL_CAST_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d ORDER BY d.name::numeric(4) LIMIT 1', [], schema), { code: 'SQL_CAST_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d ORDER BY d.name OPERATOR(public.=) $1 LIMIT 1', ['x'], schema), { code: 'SQL_OPERATOR_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d ORDER BY d.name FETCH FIRST 1 ROWS WITH TIES', [], schema), { code: 'SQL_LIMIT_OPTION_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT f.personnel_id AS person_id FROM public.fm_monthly_records f LIMIT 1', [], schema), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validateAtomicSql('SELECT p.id AS person_id, sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id GROUP BY p.id LIMIT 20', [], schema), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validateAtomicSql('SELECT max(p.id) AS person_id FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id LIMIT 1', [], schema), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validateAtomicSql('SELECT count(f.personnel_id) AS people FROM public.fm_monthly_records f LIMIT 1', [], schema), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  const count = await validateAtomicSql('SELECT count(DISTINCT f.personnel_id) AS employees FROM public.fm_monthly_records f LIMIT 1', [], schema);
  assert.equal(count.columns[0]?.classification, 'AGGREGATE');
});

test('allows protected identifiers only inside nested aggregation and preserves lineage through aliases', async () => {
  const sql = `WITH employees AS (
    SELECT f.personnel_id AS person_key
    FROM public.fm_monthly_records f
    WHERE f.year = $1 AND f.limit_status = $2
    GROUP BY f.personnel_id
    HAVING count(DISTINCT f.month) >= $3
  ) SELECT count(*) AS employee_count FROM employees LIMIT 1`;
  const result = await validateAtomicSql(sql, ['2026', 'exceeded', '3'], schema);
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');
  await assert.rejects(validateAtomicSql(`WITH employees AS (
    SELECT f.personnel_id AS aliased_person
    FROM public.fm_monthly_records f GROUP BY f.personnel_id
  ) SELECT e.aliased_person AS identifier FROM employees e LIMIT 1`, [], schema), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validateAtomicSql('SELECT f.year AS year, count(*) AS people FROM public.fm_monthly_records f GROUP BY f.personnel_id, f.year LIMIT 10', [], schema), { code: 'SQL_PERSONAL_GROUPING_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS people FROM public.fm_monthly_records f WHERE f.personnel_id = $1 LIMIT 1', ['x'], schema), { code: 'SQL_PERSONAL_FILTER_NOT_ALLOWED' });
});

test('preserves uniqueness and protected-column lineage through derived relations', async () => {
  const joined = await validateAtomicSql(`WITH employee_keys AS (
    SELECT p.id AS employee_key FROM public.personnel p
  ) SELECT count(*) AS employees FROM public.fm_monthly_records f
  JOIN employee_keys e ON f.personnel_id = e.employee_key LIMIT 1`, [], schema);
  assert.equal(joined.columns[0]?.classification, 'AGGREGATE');

  await assert.rejects(validateAtomicSql(`WITH grouped AS (
    SELECT f.personnel_id AS person_key, sum(f.total_fm_hours) AS hours
    FROM public.fm_monthly_records f GROUP BY f.personnel_id
  ) SELECT sum(g.hours) AS total FROM grouped g ORDER BY g.person_key LIMIT 1`, [], schema), {
    code: 'SQL_PERSONAL_SORT_NOT_ALLOWED',
  });
});

test('rejects source column aliases and expression subqueries in favor of explicit CTEs', async () => {
  await assert.rejects(validateAtomicSql(
    'SELECT p.employee_key AS key FROM public.personnel p(id) LIMIT 1', [], schema,
  ), { code: 'SQL_SOURCE_COLUMN_ALIAS_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql(
    'SELECT count(*) AS employees FROM public.personnel p WHERE EXISTS (SELECT 1 FROM public.fm_monthly_records f LIMIT 1) LIMIT 1', [], schema,
  ), { code: 'SQL_SUBQUERY_FORM_NOT_ALLOWED' });
  await assert.rejects(validateAtomicSql(
    'SELECT count(*) AS employees FROM public.personnel p JOIN LATERAL (SELECT p.id AS employee_key) e ON true LIMIT 1', [], schema,
  ), { code: 'SQL_SUBQUERY_FORM_NOT_ALLOWED' });
});

test('validates all join predicates and supports verified USING joins without unsafe fanout', async () => {
  const using = await validateAtomicSql('SELECT count(*) AS reports FROM report_assistant.reports r JOIN public.daily_reports d USING (id) LIMIT 1', [], schema);
  assert.equal(using.columns[0]?.classification, 'AGGREGATE');
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id AND f.id = p.id LIMIT 1', [], schema), { code: 'SQL_JOIN_RELATIONSHIP_NOT_VERIFIED' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.personnel p JOIN public.fm_monthly_records f ON f.personnel_id = p.id LIMIT 1', [], schema), { code: 'SQL_JOIN_CARDINALITY_NOT_SAFE' });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS n FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id OR f.id = p.id LIMIT 1', [], schema), { code: 'SQL_JOIN_PREDICATE_NOT_ALLOWED' });
});

test('SQL execution accepts only relationships verified by the current database catalog', async () => {
  const query = 'SELECT sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f JOIN public.personnel p ON f.personnel_id = p.id LIMIT 1';
  const approved = getApprovedSqlRelationships();
  assert.ok(approved.some((relationship) => relationship.columns.includes('public.fm_monthly_records.personnel_id')));
  await assert.rejects(validateAtomicSql(query, [], schema, [], []), { code: 'SQL_JOIN_RELATIONSHIP_NOT_VERIFIED' });
  const result = await validateAtomicSql(query, [], schema, [], approved);
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');
  assert.deepEqual(getAtomicSqlCapabilities([]).relationships, []);
});

test('rejects unbound, unused, noncontiguous, and unbounded parameters/results', async () => {
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d WHERE d.name = $1 LIMIT 1', [], schema), { code: 'SQL_PARAMETER_REFERENCE_INVALID' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d WHERE d.name = $2 LIMIT 1', ['ops', 'dep'], schema), { code: 'SQL_PARAMETER_COUNT_MISMATCH' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d LIMIT 101', [], schema), { code: 'SQL_RESULT_LIMIT_INVALID' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d', [], schema), { code: 'SQL_RESULT_LIMIT_REQUIRED' });
});

test('emits query structure without values and identifies rejected AST paths', async () => {
  const structure = await describeAtomicSqlStructure("WITH totals AS (SELECT sum(f.total_fm_hours) AS total FROM public.fm_monthly_records f WHERE f.year = $1::integer) SELECT t.total AS result FROM totals t LIMIT 1");
  assert.deepEqual(structure.relations, ['public.fm_monthly_records']);
  assert.deepEqual(structure.columns, ['total_fm_hours', 'year']);
  assert.equal(structure.unapprovedRelationCount, 0);
  assert.deepEqual(structure.casts, ['int4']);
  assert.deepEqual(structure.operators, ['=']);
  assert.equal(structure.literalCount, 1);
  assert.doesNotMatch(JSON.stringify(structure), /result|totals/);
  await assert.rejects(validateAtomicSql('SELECT count(*) FROM public.daily_reports d LIMIT 1', [], schema), {
    code: 'SQL_OUTPUT_ALIAS_REQUIRED', fieldPath: 'targetList[0]', astNodeType: 'ResTarget',
  });
  await assert.rejects(validateAtomicSql('SELECT count(*) AS total LIMIT 1', [], schema), {
    code: 'SQL_SOURCE_REQUIRED', fieldPath: 'fromClause', astNodeType: 'SelectStmt',
  });
  await assert.rejects(validateAtomicSql("SELECT 'private department' AS label FROM public.departments d LIMIT 1", [], schema), {
    code: 'SQL_LITERAL_OR_STAR_NOT_ALLOWED', fieldPath: 'targetList.label', astNodeType: 'A_Const',
  });
});
