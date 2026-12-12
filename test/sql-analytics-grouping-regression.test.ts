import assert from 'node:assert/strict';
import test from 'node:test';
import { ATOMIC_SQL_SCHEMA } from '../src/agent/semantic/atomic-sql-business-context.js';
import { validateAtomicSql } from '../src/agent/semantic/sql-query-validator.js';

const validate = (sql: string, parameters: string[] = []) => validateAtomicSql(sql, parameters, ATOMIC_SQL_SCHEMA);

test('monthly category averages use selectable labels in windows', async () => {
  const result = await validate(`WITH monthly AS (
    SELECT d.name AS department_name, date_trunc($1::text, r.report_date::timestamp) AS month,
      sum(r.total_manhour) AS hours
    FROM report_assistant.reports r JOIN public.daily_reports dr ON r.id = dr.id::text
    JOIN public.departments d ON dr.department_id = d.id
    WHERE r.report_date >= $2::date AND r.report_date < $3::date
    GROUP BY d.name, date_trunc($1::text, r.report_date::timestamp)
  ), averages AS (
    SELECT m.department_name AS department_name, m.month AS month, m.hours AS hours,
      avg(m.hours) OVER (PARTITION BY m.department_name) AS average_hours FROM monthly m
  ) SELECT a.department_name AS department_name, a.month AS month, a.hours AS hours,
    a.average_hours AS average_hours FROM averages a
    WHERE a.hours > a.average_hours * $4::numeric LIMIT 100`, ['month','2026-01-01','2027-01-01','1.2']);
  assert.equal(result.columns.length, 4);
});

test('bounded consecutive-month cohorts count identities without protected windows', async () => {
  const intervals = Array.from({ length: 10 }, (_, i) =>
    `count(DISTINCT f.month) FILTER (WHERE f.month BETWEEN $${i+4}::integer AND $${i+6}::integer) = $3::integer`).join(' OR ');
  const result = await validate(`WITH qualifying AS (
    SELECT f.personnel_id AS person_key FROM public.fm_monthly_records f
    WHERE f.year = $1::integer AND f.limit_status = $2::text
    GROUP BY f.personnel_id HAVING ${intervals}
  ) SELECT count(DISTINCT q.person_key) AS employees FROM qualifying q LIMIT 1`,
    ['2026','limitExceeded','3', ...Array.from({ length: 12 }, (_, i) => String(i+1))]);
  assert.equal(result.columns[0]?.classification, 'AGGREGATE');
});

test('protected identity boundaries remain enforced through CTEs', async () => {
  const cte = 'WITH people AS (SELECT f.personnel_id AS person_key FROM public.fm_monthly_records f GROUP BY f.personnel_id) ';
  await assert.rejects(validate(cte + 'SELECT p.person_key AS person_key FROM people p LIMIT 10'), { code: 'SQL_PROTECTED_COLUMN_PROJECTION' });
  await assert.rejects(validate(cte + 'SELECT count(DISTINCT p.person_key) AS n FROM people p WHERE p.person_key = $1 LIMIT 1', ['x']), { code: 'SQL_PERSONAL_FILTER_NOT_ALLOWED' });
  await assert.rejects(validate('SELECT row_number() OVER (PARTITION BY f.personnel_id ORDER BY f.month) AS n FROM public.fm_monthly_records f LIMIT 10'), { code: 'SQL_PERSONAL_GROUPING_NOT_ALLOWED' });
});
