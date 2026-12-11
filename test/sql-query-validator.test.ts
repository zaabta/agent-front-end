import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from 'libpg-query';
import { describeAtomicSqlStructure, getApprovedSqlRelationships, getAtomicSqlCapabilities, validateAtomicSql as validateAtomicSqlContract, type MetricAggregation, type SqlSchema } from '../src/agent/semantic/sql-query-validator.js';
import type { AtomicSqlSemanticContract, MetricExpression, MetricGrain } from '../src/agent/semantic/atomic-sql-semantic-contract.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringNode(value: unknown): string | undefined {
  return isRecord(value) && isRecord(value.String) && typeof value.String.sval === 'string' ? value.String.sval : undefined;
}
function isFilterOperator(value: string): value is '=' | '<>' | '>' | '>=' | '<' | '<=' {
  return ['=', '<>', '>', '>=', '<', '<='].includes(value);
}

async function validateAtomicSql(
  sql: string,
  parameters: Array<string | null>,
  schema: SqlSchema,
  measures: string[] = [],
  relationships = getApprovedSqlRelationships(),
  aggregations: readonly MetricAggregation[] = [],
  expressions: readonly MetricExpression[] = [],
  grains: readonly MetricGrain[] = [],
  periods: readonly { column: string; start: string; endExclusive: string }[] = [],
  overrides: Partial<Pick<AtomicSqlSemanticContract, 'operations' | 'dimensions' | 'filters' | 'periods' | 'ordering' | 'result'>> = {},
) {
  let names: string[] = [];
  let limit = 100;
  const relations = new Map<string, string>();
  const rawFilters: Array<{ alias: string; column: string; operator: string; value: string }> = [];
  try {
    const parsed: unknown = await parse(sql);
    const statement = isRecord(parsed) && Array.isArray(parsed.stmts) ? parsed.stmts[0] : undefined;
    const body = isRecord(statement) && isRecord(statement.stmt) ? statement.stmt : undefined;
    const select = body && isRecord(body.SelectStmt) ? body.SelectStmt : undefined;
    const targets = select && Array.isArray(select.targetList) ? select.targetList : [];
    names = targets.flatMap((target) => isRecord(target) && isRecord(target.ResTarget) && typeof target.ResTarget.name === 'string'
      ? [target.ResTarget.name] : []);
    const limitNode = select && isRecord(select.limitCount) ? select.limitCount : undefined;
    const limitConst = limitNode && isRecord(limitNode.A_Const) ? limitNode.A_Const : undefined;
    const integerNode = limitConst && isRecord(limitConst.ival) ? limitConst.ival : undefined;
    if (integerNode && typeof integerNode.ival === 'number') limit = integerNode.ival;
    else {
      const cast = limitNode && isRecord(limitNode.TypeCast) ? limitNode.TypeCast : undefined;
      const argument = cast && isRecord(cast.arg) ? cast.arg : limitNode;
      const param = argument && isRecord(argument.ParamRef) ? argument.ParamRef : undefined;
      if (param && typeof param.number === 'number') limit = Number(parameters[param.number - 1]);
    }
    const walk = (value: unknown, visit: (node: Record<string, unknown>) => void) => {
      if (Array.isArray(value)) { value.forEach((child) => walk(child, visit)); return; }
      if (!isRecord(value)) return;
      visit(value);
      Object.values(value).forEach((child) => walk(child, visit));
    };
    walk(parsed, (node) => {
      const range = isRecord(node.RangeVar) ? node.RangeVar : undefined;
      if (range && typeof range.relname === 'string' && typeof range.schemaname === 'string') {
        const alias = isRecord(range.alias) && typeof range.alias.aliasname === 'string' ? range.alias.aliasname : range.relname;
        relations.set(alias, `${range.schemaname}.${range.relname}`);
      }
    });
    walk(parsed, (node) => {
      const expression = isRecord(node.A_Expr) ? node.A_Expr : undefined;
      const columnRef = expression && isRecord(expression.lexpr) && isRecord(expression.lexpr.ColumnRef) ? expression.lexpr.ColumnRef : undefined;
      const fields = columnRef && Array.isArray(columnRef.fields) ? columnRef.fields.map(stringNode).filter((value): value is string => Boolean(value)) : [];
      const alias = fields.length >= 2 ? fields.at(-2)! : '';
      const column = fields.at(-1);
      const operator = expression && Array.isArray(expression.name) ? stringNode(expression.name[0]) : undefined;
      const right = expression && isRecord(expression.rexpr) ? expression.rexpr : undefined;
      const castArg = right && isRecord(right.TypeCast) && isRecord(right.TypeCast.arg) ? right.TypeCast.arg : right;
      const param = castArg && isRecord(castArg.ParamRef) ? castArg.ParamRef : undefined;
      const index = param && typeof param.number === 'number' ? param.number - 1 : -1;
      const relation = relations.get(alias);
      const value = parameters[index];
      if (relation && column && operator && typeof value === 'string' && index >= 0)
        rawFilters.push({ alias: relation, column, operator, value });
    });
  } catch { /* Invalid SQL is rejected by the validator under test. */ }
  const operations = [
    ...aggregations.map(({ measure, operation }) => ({ kind: 'aggregate' as const, measure, operation, stages: [] })),
    ...grains.map(({ measure, stages }) => ({ kind: 'aggregate' as const, measure, operation: stages.at(-1)!.operation, stages: [...stages] })),
    ...expressions.map((expression, index) => ({ kind: 'expression' as const, output: names[index] ?? `expression_${index}`, expression })),
  ];
  const semanticPeriods = overrides.periods ?? periods.map((period, index) => ({ ...period, id: `period_${index}`, role: 'other' as const }));
  const filters = rawFilters.flatMap(({ alias, column, operator, value }) =>
    isFilterOperator(operator) && !semanticPeriods.some((period) => period.column === `${alias}.${column}`)
      ? [{ column: `${alias}.${column}`, operator, value }] : []);
  const outputType = (name: string): AtomicSqlSemanticContract['result']['requiredOutputs'][number]['type'] =>
    /^(year|month|day|fm_record_count|report_count|rank)$/i.test(name) ? 'integer'
      : /date|period/i.test(name) ? 'date'
        : /^(department|unit|limit_status|name)$/i.test(name) ? 'string' : 'number';
  const defaults: AtomicSqlSemanticContract['result'] = {
    cardinality: 'rows', groupKeys: [],
    requiredOutputs: (names.length ? names : ['__invalid_projection__']).map((name) => ({ name, type: outputType(name), nullable: true })),
    emptyRows: 'valid', periodOutputs: [], limit: { rows: limit, intent: 'bounded' },
  };
  const expressionMeasures = new Set<string>();
  const visitMetric = (expression: MetricExpression): void => {
    if ('measure' in expression) expressionMeasures.add(expression.measure);
    else if ('operator' in expression) { visitMetric(expression.left); visitMetric(expression.right); }
  };
  expressions.forEach(visitMetric);
  const declaredMeasures = [...new Set([...measures, ...expressionMeasures,
    ...(overrides.operations ?? []).flatMap((operation) => 'measure' in operation ? [operation.measure] : [])])];
  return validateAtomicSqlContract(sql, parameters, schema, {
    intentEvidence: 'model_proposed', measures: declaredMeasures, operations: overrides.operations ?? operations, filters: overrides.filters ?? filters,
    periods: semanticPeriods,
    result: { ...defaults, ...overrides.result }, dimensions: overrides.dimensions ?? [], ordering: overrides.ordering ?? [],
  }, relationships);
}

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

test('accepts parameterized aggregates, verified joins and nested CTEs, and rejects undeclared ranking windows', async () => {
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
  SELECT t.year AS year, t.month AS month, t.hours AS hours
  FROM totals t LIMIT 20`;
  const result = await validateAtomicSql(sql, ['2026', 'true'], schema);
  assert.deepEqual(result.columns.map(({ name }) => name), ['year', 'month', 'hours']);
  assert.equal(result.columns.find(({ name }) => name === 'hours')?.classification, 'AGGREGATE');
  await assert.rejects(validateAtomicSql(sql.replace('t.hours AS hours', 't.hours AS hours, rank() OVER (ORDER BY t.hours DESC) AS rank'), ['2026', 'true'], schema),
  { code: 'SQL_SEMANTIC_OPERATION_UNSUPPORTED' });
  await assert.rejects(validateAtomicSql(sql.replace('LIMIT 20', 'ORDER BY t.hours DESC LIMIT 20'), ['2026', 'true'], schema),
    { code: 'SQL_SEMANTIC_ORDERING_MISMATCH' });
  const orderedSql = sql.replace('LIMIT 20', 'ORDER BY hours DESC LIMIT 20');
  const ordered = await validateAtomicSql(orderedSql, ['2026', 'true'], schema, [], getApprovedSqlRelationships(), [], [], [], [], {
    ordering: [{ output: 'hours', direction: 'desc' }],
  });
  assert.equal(ordered.columns.at(-1)?.name, 'hours');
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
  ), { code: 'SQL_SEMANTIC_CONTRACT_INVALID' });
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

test('rejects compound metric arithmetic across independently filtered periods', async () => {
  const measure = 'report_assistant.reports.actual_manday';
  const expression = { operator: '+' as const,
    left: { measure, operation: 'sum' as const }, right: { measure, operation: 'sum' as const } };
  const periods = [
    { id: 'first', column: 'report_assistant.reports.report_date', start: '2025-01-01', endExclusive: '2026-01-01', role: 'other' as const },
    { id: 'second', column: 'report_assistant.reports.report_date', start: '2026-01-01', endExclusive: '2027-01-01', role: 'other' as const },
  ];
  const sql = `SELECT sum(r.actual_manday) FILTER (WHERE r.report_date >= $1::date AND r.report_date < $2::date) +
      sum(r.actual_manday) FILTER (WHERE r.report_date >= $3::date AND r.report_date < $4::date) AS total
    FROM report_assistant.reports r LIMIT 1`;
  await assert.rejects(validateAtomicSql(sql, ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01'], schema,
    [measure], getApprovedSqlRelationships(), [], [expression], [], [], { periods }),
  { code: 'SQL_SEMANTIC_EXPRESSION_MISMATCH' });
});

test('proves requested aggregation grains through safe nested CTEs', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const grain: MetricGrain = { measure, stages: [
    { operation: 'sum', dimensions: ['public.fm_monthly_records.year', 'public.fm_monthly_records.month'] },
    { operation: 'sum', dimensions: ['public.fm_monthly_records.year'] },
  ] };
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

test('verifies nested statistical aggregation stages and rejects a substituted outer statistic', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const sql = `WITH yearly AS (
      SELECT f.year AS year, stddev_pop(f.total_fm_hours) AS spread
      FROM public.fm_monthly_records f GROUP BY f.year
    ) SELECT avg(y.spread) AS average_spread FROM yearly y LIMIT 1`;
  const stages = [
    { operation: 'stddev_pop' as const, dimensions: ['public.fm_monthly_records.year'] },
    { operation: 'avg' as const, dimensions: [] },
  ];
  const valid = await validateAtomicSql(sql, [], schema, [measure], getApprovedSqlRelationships(), [], [], [{ measure, stages }]);
  assert.equal(valid.columns[0]?.name, 'average_spread');
  await assert.rejects(validateAtomicSql(sql.replace('avg(y.spread)', 'sum(y.spread)'), [], schema, [measure],
    getApprovedSqlRelationships(), [], [], [{ measure, stages }]), { code: 'SQL_SEMANTIC_GRAIN_MISMATCH' });
  await assert.rejects(validateAtomicSql(`WITH yearly AS (
      SELECT f.year AS year, stddev_pop(f.total_fm_hours) AS spread
      FROM public.fm_monthly_records f GROUP BY f.year
    ) SELECT avg(y.spread) AS average_spread FROM yearly y WHERE y.year >= $1::integer LIMIT 1`, ['2026'], schema,
    [measure], getApprovedSqlRelationships(), [], [], [{ measure, stages }], [], {
      filters: [{ column: 'public.fm_monthly_records.year', operator: '>=', value: '2026' }],
    }), { code: 'SQL_SEMANTIC_GRAIN_MISMATCH' });
});

test('proves only approved parameterized date-truncation grains on date columns', async () => {
  const measure = 'report_assistant.reports.actual_manday';
  const grain: MetricGrain = { measure, stages: [{ operation: 'sum', dimensions: [
    'date_trunc:month:report_assistant.reports.report_date',
  ] }] };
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

test('validates dimensions, group identity, filters, and declared result outputs from the same contract', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const sql = `SELECT f.year AS year, sum(f.total_fm_hours) AS hours
    FROM public.fm_monthly_records f WHERE f.year = $1::integer GROUP BY f.year LIMIT 20`;
  const resultContract = {
    cardinality: 'grouped' as const,
    groupKeys: ['year'],
    requiredOutputs: [
      { name: 'year', type: 'integer' as const, nullable: false },
      { name: 'hours', type: 'number' as const, nullable: true },
    ],
    emptyRows: 'valid' as const, periodOutputs: [], limit: { rows: 20, intent: 'bounded' as const },
  };
  const contract = {
    dimensions: [{ source: 'public.fm_monthly_records.year', output: 'year', bucket: 'none' as const }],
    result: resultContract,
  };
  const valid = await validateAtomicSql(sql, ['2026'], schema, [measure], getApprovedSqlRelationships(),
    [{ measure, operation: 'sum' }], [], [], [], contract);
  assert.equal(valid.columns.length, 2);

  await assert.rejects(validateAtomicSql(sql, ['2026'], schema, [measure], getApprovedSqlRelationships(),
    [{ measure, operation: 'sum' }], [], [], [], {
      ...contract,
      filters: [{ column: 'public.fm_monthly_records.year', operator: '=', value: '2025' }],
    }), { code: 'SQL_SEMANTIC_FILTER_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT f.year AS year, sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f GROUP BY f.month LIMIT 20',
    [], schema, [measure], getApprovedSqlRelationships(), [{ measure, operation: 'sum' }], [], [], [], contract,
  ), { code: 'SQL_SEMANTIC_DIMENSION_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT f.year AS year, sum(f.total_fm_hours) AS hours FROM public.fm_monthly_records f WHERE f.year = $1::integer GROUP BY f.year LIMIT 10',
    ['2026'], schema, [measure], getApprovedSqlRelationships(), [{ measure, operation: 'sum' }], [], [], [], contract,
  ), { code: 'SQL_SEMANTIC_RESULT_LIMIT_MISMATCH' });
});

test('validates window operands, partitions, order, frame, and rejects uncontracted or mismatched windows', async () => {
  const sql = `SELECT d.name AS name,
      row_number() OVER (PARTITION BY d.name ORDER BY d.name ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS rn
    FROM public.departments d ORDER BY rn DESC LIMIT 10`;
  const window = { kind: 'window' as const, output: 'rn', function: 'row_number' as const, operand: null,
    partitionBy: ['name'], orderBy: [{ dimension: 'name', direction: 'asc' as const }], frame: 'running' as const, adjacency: 'none' as const };
  const contract = {
    operations: [window], ordering: [{ output: 'rn', direction: 'desc' as const }],
    result: { cardinality: 'rows' as const, groupKeys: [], emptyRows: 'valid' as const,
      requiredOutputs: [{ name: 'name', type: 'string' as const, nullable: false }, { name: 'rn', type: 'integer' as const, nullable: false }],
      periodOutputs: [], limit: { rows: 10, intent: 'bounded' as const } },
  };
  const valid = await validateAtomicSql(sql, [], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract);
  assert.equal(valid.columns[1]?.name, 'rn');
  await assert.rejects(validateAtomicSql(sql, [], schema), { code: 'SQL_SEMANTIC_OPERATION_UNSUPPORTED' });
  await assert.rejects(validateAtomicSql(sql, [], schema, [], getApprovedSqlRelationships(), [], [], [], [], {
    ...contract, operations: [{ ...window, partitionBy: [] }],
  }), { code: 'SQL_SEMANTIC_WINDOW_MISMATCH' });
  await assert.rejects(validateAtomicSql(sql.replace('ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW', 'ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING'),
    [], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract), { code: 'SQL_SEMANTIC_WINDOW_MISMATCH' });
});

test('requires aggregate window operands to carry the contract aggregation grain', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const grain: MetricGrain = { measure, stages: [{ operation: 'sum', dimensions: ['public.fm_monthly_records.year'] }] };
  const aggregateOperation: Extract<AtomicSqlSemanticContract['operations'][number], { kind: 'aggregate' }> =
    { kind: 'aggregate', measure, operation: 'sum', stages: grain.stages };
  const declaredWindow: Extract<AtomicSqlSemanticContract['operations'][number], { kind: 'window' }> = {
    kind: 'window', output: 'running', function: 'sum', operand: 'hours', partitionBy: [],
    orderBy: [{ dimension: 'year', direction: 'asc' }], frame: 'running', adjacency: 'none',
  };
  const sql = `WITH totals AS (
      SELECT f.year AS year, sum(f.total_fm_hours) AS hours
      FROM public.fm_monthly_records f GROUP BY f.year
    ) SELECT t.year AS year, t.hours AS hours,
      sum(t.hours) OVER (ORDER BY t.year ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
    FROM totals t ORDER BY year ASC LIMIT 20`;
  const contract = {
    measures: [measure],
    operations: [aggregateOperation, declaredWindow],
    dimensions: [{ source: 'public.fm_monthly_records.year', output: 'year', bucket: 'none' as const }],
    ordering: [{ output: 'year', direction: 'asc' as const }],
    result: { cardinality: 'grouped' as const, groupKeys: ['year'], emptyRows: 'valid' as const,
      requiredOutputs: [{ name: 'year', type: 'integer' as const, nullable: false }, { name: 'hours', type: 'number' as const, nullable: true },
        { name: 'running', type: 'number' as const, nullable: true }], periodOutputs: [], limit: { rows: 20, intent: 'bounded' as const } },
  };
  assert.equal((await validateAtomicSql(sql, [], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract)).columns[2]?.name, 'running');
  await assert.rejects(validateAtomicSql(sql, [], schema, [], getApprovedSqlRelationships(), [], [], [], [], {
    ...contract, operations: [aggregateOperation, { ...declaredWindow, operand: 'year' }],
  }), { code: 'SQL_SEMANTIC_WINDOW_MISMATCH' });
  await assert.rejects(validateAtomicSql(
    'SELECT sum(f.total_fm_hours) OVER (ORDER BY f.year) AS running FROM public.fm_monthly_records f LIMIT 20', [], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], { ...contract, operations: [declaredWindow],
      dimensions: [], ordering: [], result: { ...contract.result, cardinality: 'rows', groupKeys: [],
        requiredOutputs: [{ name: 'running', type: 'number' as const, nullable: true }] } },
  ), { code: 'SQL_SEMANTIC_WINDOW_MISMATCH' });
});

test('validates top-N ranking, deterministic ordering, group grain, and exact limit', async () => {
  const measure = 'public.fm_monthly_records.total_fm_hours';
  const sql = `WITH totals AS (
      SELECT f.year AS year, sum(f.total_fm_hours) AS hours
      FROM public.fm_monthly_records f GROUP BY f.year
    ) SELECT t.year AS year, t.hours AS hours,
      rank() OVER (ORDER BY t.hours DESC) AS rank
    FROM totals t ORDER BY rank ASC, year ASC LIMIT 2`;
  const contract = {
    measures: [measure],
    operations: [
      { kind: 'aggregate' as const, measure, operation: 'sum' as const, stages: [] },
      { kind: 'window' as const, output: 'rank', function: 'rank' as const, operand: null, partitionBy: [],
        orderBy: [{ dimension: 'hours', direction: 'desc' as const }], frame: 'default' as const, adjacency: 'none' as const },
      { kind: 'ranking' as const, measureOutput: 'hours', rankOutput: 'rank', direction: 'desc' as const, count: 2 },
    ],
    dimensions: [{ source: 'public.fm_monthly_records.year', output: 'year', bucket: 'none' as const }],
    ordering: [{ output: 'rank', direction: 'asc' as const }, { output: 'year', direction: 'asc' as const }],
    result: { cardinality: 'top_n' as const, groupKeys: ['year'], emptyRows: 'valid' as const,
      requiredOutputs: [{ name: 'year', type: 'integer' as const, nullable: false }, { name: 'hours', type: 'number' as const, nullable: true },
        { name: 'rank', type: 'integer' as const, nullable: false }], periodOutputs: [], limit: { rows: 2, intent: 'top_n' as const } },
  };
  assert.equal((await validateAtomicSql(sql, [], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract)).limit, 2);
  await assert.rejects(validateAtomicSql(sql.replace('ORDER BY rank ASC, year ASC', 'ORDER BY rank ASC'), [], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], contract), { code: 'SQL_SEMANTIC_ORDERING_MISMATCH' });
  await assert.rejects(validateAtomicSql(sql.replace('rank() OVER (ORDER BY t.hours DESC)', 'rank() OVER (ORDER BY t.hours ASC)'), [], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], contract), { code: 'SQL_SEMANTIC_WINDOW_MISMATCH' });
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

test('validates independent period-to-aggregate lineage and absolute comparison arithmetic', async () => {
  const measure = 'report_assistant.reports.actual_manday';
  const periods = [
    { id: 'baseline', column: 'report_assistant.reports.report_date', start: '2025-01-01', endExclusive: '2026-01-01', role: 'baseline' as const },
    { id: 'target', column: 'report_assistant.reports.report_date', start: '2026-01-01', endExclusive: '2027-01-01', role: 'target' as const },
  ];
  const sql = `WITH totals AS (
      SELECT sum(r.actual_manday) FILTER (WHERE r.report_date >= $1::date AND r.report_date < $2::date) AS baseline_hours,
        sum(r.actual_manday) FILTER (WHERE r.report_date >= $3::date AND r.report_date < $4::date) AS target_hours
      FROM report_assistant.reports r
    ) SELECT t.baseline_hours AS baseline_hours, t.target_hours AS target_hours,
      t.target_hours - t.baseline_hours AS change
    FROM totals t LIMIT 1`;
  const contract = {
    measures: [measure], periods, operations: [{ kind: 'comparison' as const, output: 'change', measure, operation: 'sum' as const,
      baselinePeriodId: 'baseline', baselineOutput: 'baseline_hours', targetPeriodId: 'target', targetOutput: 'target_hours', calculation: 'absolute_difference' as const }],
    result: { cardinality: 'scalar' as const, groupKeys: [], emptyRows: 'valid' as const,
      requiredOutputs: [{ name: 'baseline_hours', type: 'number' as const, nullable: true },
        { name: 'target_hours', type: 'number' as const, nullable: true }, { name: 'change', type: 'number' as const, nullable: true }],
      periodOutputs: [{ periodId: 'baseline', output: 'baseline_hours' }, { periodId: 'target', output: 'target_hours' }],
      limit: { rows: 1, intent: 'scalar' as const } },
  };
  const valid = await validateAtomicSql(sql, ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01'], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], contract);
  assert.equal(valid.columns.at(-1)?.classification, 'AGGREGATE');
  const percentageSql = sql.replace('t.target_hours - t.baseline_hours',
    '((t.target_hours::numeric - t.baseline_hours::numeric) / NULLIF(t.baseline_hours::numeric, $5::numeric)) * $6::numeric');
  const percentageContract = { ...contract, operations: [{ ...contract.operations[0]!, calculation: 'percentage_change' as const }] };
  assert.equal((await validateAtomicSql(percentageSql, ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01', '0', '100'], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], percentageContract)).columns.at(-1)?.name, 'change');
  await assert.rejects(validateAtomicSql(percentageSql, ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01', '1', '100'], schema,
    [], getApprovedSqlRelationships(), [], [], [], [], percentageContract), { code: 'SQL_SEMANTIC_COMPARISON_MISMATCH' });
  await assert.rejects(validateAtomicSql(sql.replace('$3::date', '$1::date'),
    ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01'], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract),
  { code: 'SQL_SEMANTIC_PERIOD_MISMATCH' });
  await assert.rejects(validateAtomicSql(sql.replace('t.target_hours - t.baseline_hours', 't.baseline_hours - t.target_hours'),
    ['2025-01-01', '2026-01-01', '2026-01-01', '2027-01-01'], schema, [], getApprovedSqlRelationships(), [], [], [], [], contract),
  { code: 'SQL_SEMANTIC_COMPARISON_MISMATCH' });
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
    ['100', '0', '2025', '2026', '1', '12', '25'], schema, [], getApprovedSqlRelationships(), [], [], [], [], {
      filters: [
        { column: 'public.fm_monthly_records.year', operator: 'in', values: ['2025', '2026'] },
        { column: 'public.fm_monthly_records.month', operator: 'between', lower: '1', upper: '12' },
      ],
    },
  );
  assert.equal(result.limit, 25);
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
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d LIMIT 101', [], schema), { code: 'SQL_SEMANTIC_CONTRACT_INVALID' });
  await assert.rejects(validateAtomicSql('SELECT d.name AS name FROM public.departments d', [], schema), { code: 'SQL_RESULT_LIMIT_REQUIRED' });
});

test('emits query structure without values and identifies rejected AST paths', async () => {
  const structure = await describeAtomicSqlStructure("WITH totals AS (SELECT sum(f.total_fm_hours) AS total FROM public.fm_monthly_records f WHERE f.year = $1::integer) SELECT t.total AS result FROM totals t LIMIT 1");
  if ('parseFailed' in structure) assert.fail('query structure parsing should succeed');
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
