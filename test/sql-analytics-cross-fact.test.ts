import assert from 'node:assert/strict';
import test from 'node:test';
import { ATOMIC_SQL_SCHEMA } from '../src/agent/semantic/atomic-sql-business-context.js';
import { getApprovedSqlRelationships, validateAtomicSql } from '../src/agent/semantic/sql-query-validator.js';

const validate = (sql: string, parameters: string[]) =>
  validateAtomicSql(sql, parameters, ATOMIC_SQL_SCHEMA, getApprovedSqlRelationships());

test('compares independent fixed-period fact aggregates by a proven department key', async () => {
  const result = await validate(`WITH daily AS (
    SELECT d.name AS department_name, sum(r.total_manhour) AS daily_hours
    FROM report_assistant.reports r
    JOIN public.daily_reports dr ON r.id = dr.id::text
    JOIN public.departments d ON dr.department_id = d.id
    WHERE r.report_date >= $1::date AND r.report_date < $2::date
    GROUP BY d.name
  ), fm AS (
    SELECT f.department_name AS department_name, sum(f.total_fm_hours) AS overtime_hours
    FROM public.fm_monthly_records f
    WHERE f.year = $3::integer AND f.month = $4::integer
    GROUP BY f.department_name
  )
  SELECT f.department_name AS department_name, d.daily_hours AS daily_hours,
    f.overtime_hours AS overtime_hours
  FROM fm f LEFT JOIN daily d ON f.department_name = d.department_name
  LIMIT 100`, ['2026-11-01', '2026-12-01', '2026', '11']);

  assert.deepEqual(result.columns.map(({ name }) => name), ['department_name', 'daily_hours', 'overtime_hours']);
});

test('does not infer grouped-key uniqueness when the right CTE groups by extra keys', async () => {
  await assert.rejects(validate(`WITH daily AS (
    SELECT d.name AS department_name, sum(r.total_manhour) AS daily_hours
    FROM report_assistant.reports r
    JOIN public.daily_reports dr ON r.id = dr.id::text
    JOIN public.departments d ON dr.department_id = d.id
    WHERE r.report_date >= $1::date AND r.report_date < $2::date
    GROUP BY d.name, d.id
  ), fm AS (
    SELECT f.department_name AS department_name, sum(f.total_fm_hours) AS overtime_hours
    FROM public.fm_monthly_records f
    WHERE f.year = $3::integer AND f.month = $4::integer
    GROUP BY f.department_name
  )
  SELECT f.department_name AS department_name, d.daily_hours AS daily_hours,
    f.overtime_hours AS overtime_hours
  FROM fm f LEFT JOIN daily d ON f.department_name = d.department_name
  LIMIT 100`, ['2026-11-01', '2026-12-01', '2026', '11']), { code: 'SQL_JOIN_UNIQUENESS_NOT_PROVEN' });
});

test('cross-fact multi-period joins require matching department, year, and month keys', async () => {
  const query = `WITH daily AS (
    SELECT d.name AS department_name, date_part($1, r.report_date) AS report_year,
      date_part($2, r.report_date) AS report_month, sum(r.total_manhour) AS daily_hours
    FROM report_assistant.reports r
    JOIN public.daily_reports dr ON r.id = dr.id::text
    JOIN public.departments d ON dr.department_id = d.id
    WHERE r.report_date >= $3::date AND r.report_date < $4::date
    GROUP BY d.name, date_part($1, r.report_date), date_part($2, r.report_date)
  ), fm AS (
    SELECT f.department_name AS department_name, f.year AS fm_year, f.month AS fm_month,
      sum(f.total_fm_hours) AS overtime_hours
    FROM public.fm_monthly_records f
    WHERE f.year = $5::integer AND f.month BETWEEN $6::integer AND $7::integer
    GROUP BY f.department_name, f.year, f.month
  )
  SELECT f.department_name AS department_name, f.fm_year AS fm_year, f.fm_month AS fm_month,
    d.daily_hours AS daily_hours, f.overtime_hours AS overtime_hours
  FROM fm f LEFT JOIN daily d ON f.department_name = d.department_name
    AND f.fm_year = d.report_year AND f.fm_month = d.report_month
  LIMIT 100`;
  const parameters = ['year', 'month', '2026-11-01', '2027-01-01', '2026', '11', '12'];
  const result = await validate(query, parameters);
  assert.equal(result.columns.length, 5);

  await assert.rejects(validate(query.replace(' AND f.fm_month = d.report_month', ''), parameters),
    { code: 'SQL_JOIN_PREDICATE_NOT_ALLOWED' });
});
