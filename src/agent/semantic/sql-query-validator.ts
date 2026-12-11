import { parse } from 'libpg-query';
import { ATOMIC_SQL_RELATIONS, ATOMIC_SQL_SCHEMA, ATOMIC_METRIC_UNITS } from './atomic-sql-business-context.js';
import { METRIC_AGGREGATIONS } from './semantic.constants.js';
import { atomicSqlSemanticContractSchema, contractMeasureRequirements, type AtomicSqlSemanticContract, type MetricAggregation, type MetricExpression, type MetricGrain, type MetricPeriod } from './atomic-sql-semantic-contract.js';
export type { AtomicSqlSemanticContract, MetricAggregation, MetricExpression, MetricGrain, MetricPeriod } from './atomic-sql-semantic-contract.js';
export { METRIC_AGGREGATIONS } from './semantic.constants.js';

export type SqlRelation = {
  columns: Record<string, { type: string; databaseType?: string; classification: 'INTERNAL' | 'AGGREGATE' | 'PERSONAL'; selectable: boolean }>;
};
export type SqlRelationship =
  | { columns: string; cardinality: 'one-to-one' }
  | { columns: string; cardinality: 'many-to-one'; many: string; one: string };
export type SqlSchema = Record<string, SqlRelation>;
export type SqlParameter = string | null;
export type ValidatedSql = {
  sql: string;
  parameters: SqlParameter[];
  limit: number;
  columns: Array<{ name: string; type: string; format?: string; classification: 'INTERNAL' | 'AGGREGATE' }>;
};
export type SqlStructureSummary = {
  statementCount: number;
  statementTypes: string[];
  relations: string[];
  columns: string[];
  unapprovedRelationCount: number;
  cteCount: number;
  joinCount: number;
  functions: string[];
  operators: string[];
  casts: string[];
  parameterCount: number;
  literalCount: number;
  wildcardCount: number;
};

type Node = Record<string, any>;
type GrainStage = MetricGrain['stages'][number];
type PeriodScan = { id: string; column: string; matched: boolean };
type Source = { physicalRelation?: string; periodLineage?: readonly PeriodScan[]; temporalDimensions?: Map<string, string>; grainProofs?: Map<string, MetricGrain>; windowProofs?: Map<string, string>; comparisonProofs?: Map<string, string>; multiplied?: boolean; metricExpressions?: Map<string, string>; metricAggregations?: Map<string, Set<string>>; columns: Map<string, Set<string>>; types?: Map<string, { type: string; format?: string }>; classifications?: Map<string, 'INTERNAL' | 'AGGREGATE'>; relations?: Set<string>; uniqueColumns?: Set<string>; directColumns?: Map<string, string>; groupDimensions?: Set<string> };
type Scope = { outputOrigins?: Map<string, Set<string>>; aliases: Map<string, Source>; ctes: Map<string, Source>; usingColumns: Set<string> };

const MAX_SQL_LENGTH = 24_000;
const MAX_PARAMETERS = 32;
const MAX_COLUMNS = 32;
const MAX_ROWS = 100;
const MAX_AST_DEPTH = 32;
const MAX_AST_NODES = 10_000;
const READ_ONLY_FUNCTIONS = new Set([
  'abs', 'avg', 'ceil', 'ceiling', 'coalesce', 'count', 'date_part', 'date_trunc', 'dense_rank',
  'first_value', 'floor', 'greatest', 'last_value', 'least', 'lag', 'lead', 'lower', 'make_date',
  'max', 'min', 'nullif', 'ntile', 'rank', 'row_number', 'round', 'sum', 'trim', 'upper',
  'jsonb_array_length', 'jsonb_typeof', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'corr',
]);
const OPERATORS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '||', 'LIKE', 'ILIKE', 'BETWEEN', 'NOT BETWEEN']);
const TYPES = new Set(['bigint', 'bool', 'boolean', 'date', 'decimal', 'double precision', 'float4', 'float8', 'int2', 'int4', 'int8', 'integer', 'numeric', 'real', 'smallint', 'text', 'timestamp', 'timestamp without time zone', 'timestamp with time zone', 'timestamptz', 'varchar']);
const EXPRESSION_NODES = new Set([
  'A_Expr', 'A_Const', 'A_Star', 'BoolExpr', 'BooleanTest', 'CaseExpr', 'CaseWhen', 'CoalesceExpr',
  'ColumnRef', 'FuncCall', 'MinMaxExpr', 'NullIfExpr', 'NullTest', 'ParamRef', 'SQLValueFunction',
  'SortBy', 'String', 'SubLink', 'TypeCast', 'TypeName', 'WindowDef',
]);
const SELECT_FIELDS = new Set([
  'targetList', 'fromClause', 'whereClause', 'groupClause', 'havingClause', 'sortClause', 'limitCount',
  'limitOffset', 'limitOption', 'op', 'withClause', 'distinctClause', 'windowClause', 'lockingClause',
  'intoClause', 'valuesLists', 'larg', 'rarg', 'all',
]);
const ALLOWED_RELATIONS = new Set<string>(ATOMIC_SQL_RELATIONS);
const VERIFIED_JOINS = new Map([
  [pair('report_assistant.reports.id', 'public.daily_reports.id'), { cardinality: 'one-to-one' }],
  [pair('public.daily_reports.department_id', 'public.departments.id'), { many: 'public.daily_reports', one: 'public.departments', cardinality: 'many-to-one' }],
  [pair('public.fm_monthly_records.personnel_id', 'public.personnel.id'), { many: 'public.fm_monthly_records', one: 'public.personnel', cardinality: 'many-to-one' }],
  [pair('public.attendance_devamsiz_deliveries.run_id', 'public.attendance_devamsiz_runs.id'), { many: 'public.attendance_devamsiz_deliveries', one: 'public.attendance_devamsiz_runs', cardinality: 'many-to-one' }],
  [pair('public.attendance_devamsiz_deliveries.recipient_id', 'public.attendance_notification_recipients.id'), { many: 'public.attendance_devamsiz_deliveries', one: 'public.attendance_notification_recipients', cardinality: 'many-to-one' }],
  [pair('public.attendance_recipient_assignments.recipient_id', 'public.attendance_notification_recipients.id'), { many: 'public.attendance_recipient_assignments', one: 'public.attendance_notification_recipients', cardinality: 'many-to-one' }],
] as const);

// Shared generation contract; authorization remains enforced by the validator.
export function getAtomicSqlCapabilities(relationships: readonly SqlRelationship[] = getApprovedSqlRelationships()) {
  return {
    functions: [...READ_ONLY_FUNCTIONS], operators: [...OPERATORS], casts: [...TYPES],
    maxParameters: MAX_PARAMETERS, maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS,
    relationships, metricUnits: ATOMIC_METRIC_UNITS,
    restrictions: ['No set operations (UNION, INTERSECT, EXCEPT)', 'No recursive CTEs',
      'No cast modifiers or array casts', 'Bind expression constants', 'No unverified joins', 'No expression subqueries; use CTEs', 'Join keys must be direct columns; right key must retain proven uniqueness', 'No source column alias lists or lateral subqueries'],
  };
}

export function getApprovedSqlRelationships(): SqlRelationship[] {
  return [...VERIFIED_JOINS].map(([columns, rule]) => ({ columns, ...rule }));
}

function pair(left: string, right: string) { return [left, right].sort().join('='); }
function record(value: unknown): value is Node { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }
function oneNode(value: unknown): [string, Node] | undefined {
  if (!record(value)) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 && /^[A-Z][A-Za-z0-9_]*$/.test(keys[0]!) && record(value[keys[0]!])
    ? [keys[0]!, value[keys[0]!] as Node]
    : undefined;
}
function str(value: unknown) {
  const node = oneNode(value);
  return node?.[0] === 'String' && typeof node[1].sval === 'string' ? node[1].sval : undefined;
}
function fail(code: string, fieldPath?: string, astNodeType?: string): never {
  throw Object.assign(new Error(code), { code, ...(fieldPath ? { fieldPath } : {}), ...(astNodeType ? { astNodeType } : {}) });
}
function safePath(value: string) { return /^[a-z_][a-z0-9_.]{0,95}$/i.test(value) ? value : 'query'; }

export async function validateAtomicSql(
  sql: string,
  parameters: SqlParameter[],
  schema: SqlSchema,
  contract: AtomicSqlSemanticContract,
  relationships: readonly SqlRelationship[] = getApprovedSqlRelationships(),
): Promise<ValidatedSql> {
  const parsedContract = atomicSqlSemanticContractSchema.safeParse(contract);
  if (!parsedContract.success) fail('SQL_SEMANTIC_CONTRACT_INVALID');
  contract = parsedContract.data;
  if (typeof sql !== 'string' || !sql.trim() || sql.length > MAX_SQL_LENGTH) fail('SQL_LENGTH_INVALID');
  if (!Array.isArray(parameters) || parameters.length > MAX_PARAMETERS || parameters.some((item) => item !== null && typeof item !== 'string')) fail('SQL_PARAMETERS_INVALID');
  let parsed: any;
  try { parsed = await parse(sql); } catch { fail('SQL_PARSE_FAILED'); }
  if (parsed?.version == null || Math.floor(Number(parsed.version) / 10_000) !== 16) fail('SQL_PARSER_VERSION_MISMATCH');
  if (!Array.isArray(parsed.stmts) || parsed.stmts.length !== 1) fail('SQL_SINGLE_SELECT_REQUIRED');
  const root = parsed.stmts[0]?.stmt;
  if (!record(root) || Object.keys(root).length !== 1 || !root.SelectStmt) fail('SQL_SELECT_REQUIRED');

  const verifiedJoins = new Map(relationships.map((rule) => [rule.columns, rule]));
  const requiredMeasures = contractMeasureRequirements(contract);
  const requiredAggregations: MetricAggregation[] = contract.operations.flatMap((operation) =>
    operation.kind === 'aggregate' && !operation.stages.length
      ? [{ measure: operation.measure, operation: operation.operation }] : []);
  const requiredExpressions: MetricExpression[] = contract.operations.flatMap((operation) => operation.kind === 'expression' ? [operation.expression] : []);
  const requiredGrains: MetricGrain[] = contract.operations.flatMap((operation) => operation.kind === 'aggregate' && operation.stages.length
    ? [{ measure: operation.measure, stages: operation.stages }] : []);
  const requiredPeriods: MetricPeriod[] = contract.periods;
  const usedParams = new Set<number>();
  const periodScans: PeriodScan[] = [];
  const matchedContractFilters = new Set<number>();
  let finalResultLimit: number | undefined;
  const validDate = (value: unknown): value is string => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (contract.result.periodOutputs.length && !contract.operations.some((operation) => operation.kind === 'comparison'))
    fail('SQL_SEMANTIC_PERIOD_MISMATCH');
  for (const period of requiredPeriods) {
    const dot = period.column.lastIndexOf('.');
    const column = schema[period.column.slice(0, dot)]?.columns[period.column.slice(dot + 1)];
    if (!column?.selectable || column.classification !== 'INTERNAL' || (column.databaseType ?? column.type) !== 'date' ||
        !validDate(period.start) || !validDate(period.endExclusive) || period.start >= period.endExclusive)
      fail('SQL_SEMANTIC_PERIOD_MISMATCH');
  }
  let visitedNodes = 0;
  const visitExpression = (value: unknown, scope: Scope, outputAliases = new Set<string>(), depth = 0, fieldPath = 'query'): Set<string> => {
    if (depth > MAX_AST_DEPTH) fail('SQL_AST_DEPTH_EXCEEDED');
    if (Array.isArray(value)) return new Set(value.flatMap((item, index) => [...visitExpression(item, scope, outputAliases, depth + 1, `${fieldPath}[${index}]`)]));
    if (!record(value)) return new Set();
    const current = oneNode(value);
    if (current) {
      const [kind, node] = current;
      visitedNodes++;
      if (visitedNodes > MAX_AST_NODES) fail('SQL_AST_NODE_LIMIT_EXCEEDED');
      if (kind === 'ColumnRef') {
        if (node.fields?.some((field: unknown) => oneNode(field)?.[0] === 'A_Star')) fail('SQL_LITERAL_OR_STAR_NOT_ALLOWED', fieldPath, 'A_Star');
        return resolveColumn(node, scope, outputAliases);
      }
      if (kind === 'A_Star' || kind === 'A_Const') fail('SQL_LITERAL_OR_STAR_NOT_ALLOWED', fieldPath, kind);
      if (kind === 'ParamRef') {
        const index = Number(node.number);
        if (!Number.isInteger(index) || index < 1 || index > parameters.length) fail('SQL_PARAMETER_REFERENCE_INVALID');
        usedParams.add(index);
        return new Set();
      }
      if (kind === 'FuncCall' && node.over && !contract.operations.some((operation) =>
        operation.kind === 'window' && fieldPath === `targetList.${operation.output}`)) fail('SQL_SEMANTIC_OPERATION_UNSUPPORTED');
      if (kind === 'FuncCall') {
        validateFunction(node);
        return unionOrigins(Object.entries(node).map(([key, item]) => visitExpression(item, scope, outputAliases, depth + 1, `${fieldPath}.${key}`)));
      }
      if (kind === 'A_Expr') {
        validateOperator(node);
        const list = oneNode(node.rexpr);
        if (list?.[0] === 'List') {
          if (!['AEXPR_IN', 'AEXPR_BETWEEN', 'AEXPR_NOT_BETWEEN'].includes(String(node.kind)) ||
              !Array.isArray(list[1].items) || !list[1].items.length ||
              Object.keys(list[1]).some((key) => key !== 'items')) fail('SQL_AST_NODE_NOT_ALLOWED', fieldPath, 'List');
          if (node.kind !== 'AEXPR_IN' && list[1].items.length !== 2) fail('SQL_OPERATOR_NOT_ALLOWED');
          return unionOrigins([
            visitExpression(node.lexpr, scope, outputAliases, depth + 1, `${fieldPath}.lexpr`),
            visitExpression(list[1].items, scope, outputAliases, depth + 1, `${fieldPath}.rexpr.items`),
          ]);
        }
      }
      if (kind === 'TypeCast') validateCast(node);
      if (kind === 'SQLValueFunction' && !['SVFOP_CURRENT_DATE', 'SVFOP_CURRENT_TIMESTAMP'].includes(String(node.op)))
        fail('SQL_FUNCTION_NOT_ALLOWED');
      if (kind === 'SubLink') {
        fail('SQL_SUBQUERY_FORM_NOT_ALLOWED', fieldPath, kind);
      }
      if (!EXPRESSION_NODES.has(kind)) fail('SQL_AST_NODE_NOT_ALLOWED', safePath(kind));
      if (kind === 'String' || kind === 'TypeName') return new Set();
      return unionOrigins(Object.entries(node).map(([key, item]) => visitExpression(item, scope, outputAliases, depth + 1, `${fieldPath}.${key}`)));
    }
    return unionOrigins(Object.entries(value).map(([key, item]) => visitExpression(item, scope, outputAliases, depth + 1, `${fieldPath}.${key}`)));
  };

  const validateSelect = (select: Node, outer: Scope, depth: number, requireLimit: boolean, finalOutput: boolean): Source => {
    if (depth > MAX_AST_DEPTH) fail('SQL_AST_DEPTH_EXCEEDED');
    for (const key of Object.keys(select)) if (!SELECT_FIELDS.has(key)) fail('SQL_SELECT_FIELD_NOT_ALLOWED', safePath(key));
    if (select.all || select.intoClause || select.lockingClause || select.valuesLists || select.larg || select.rarg || select.op !== 'SETOP_NONE')
      fail('SQL_SELECT_OPERATION_NOT_ALLOWED');
    if (select.limitOption !== undefined && !['LIMIT_OPTION_DEFAULT', 'LIMIT_OPTION_COUNT'].includes(select.limitOption)) fail('SQL_LIMIT_OPTION_NOT_ALLOWED');

    const ctes = new Map(outer.ctes);
    const withClause = select.withClause;
    if (withClause !== undefined && (!record(withClause) || !Array.isArray(withClause.ctes))) fail('SQL_CTE_FORM_NOT_ALLOWED');
    if (withClause) {
      const clause = withClause as Node;
      if (clause.recursive || !Array.isArray(clause.ctes)) fail('SQL_RECURSIVE_CTE_NOT_ALLOWED');
      for (const entry of clause.ctes) {
        const ctePair = oneNode(entry);
        if (ctePair?.[0] !== 'CommonTableExpr') fail('SQL_CTE_FORM_NOT_ALLOWED');
        const cte = ctePair[1];
        if (typeof cte.ctename !== 'string' || ctes.has(cte.ctename)) fail('SQL_CTE_NAME_INVALID');
        const queryPair = oneNode(cte.ctequery);
        if (queryPair?.[0] !== 'SelectStmt') fail('SQL_CTE_MUST_BE_SELECT');
        const source = validateSelect(queryPair[1], { ...outer, ctes }, depth + 1, false, false);
        const aliases = queryOutputNames(queryPair[1]);
        const cteNames = Array.isArray(cte.aliascolnames) ? cte.aliascolnames.map(str) : [];
        if (cteNames.length && (new Set(cteNames).size !== cteNames.length || cteNames.length !== aliases.length || cteNames.some((name) => !name))) fail('SQL_CTE_COLUMN_ALIAS_INVALID');
        const mapped = new Map<string, Set<string>>();
        const mappedTypes = new Map<string, { type: string; format?: string }>();
        const mappedUnique = new Set<string>();
        const mappedGrains = new Map<string, MetricGrain>();
        const mappedWindows = new Map<string, string>();
        const mappedComparisons = new Map<string, string>();
        const mappedTemporal = new Map<string, string>();
        const mappedExpressions = new Map<string, string>();
        const mappedAggregations = new Map<string, Set<string>>();
        const mappedDirect = new Map<string, string>();
        const mappedClassifications = new Map<string, 'INTERNAL' | 'AGGREGATE'>();
        (cteNames.length ? cteNames as string[] : aliases).forEach((name, index) => {
          const temporal = source.temporalDimensions?.get(aliases[index]!);
          if (temporal) mappedTemporal.set(name, temporal);
          const grain = source.grainProofs?.get(aliases[index]!);
          if (grain) mappedGrains.set(name, grain);
          const window = source.windowProofs?.get(aliases[index]!);
          if (window) mappedWindows.set(name, window);
          const comparison = source.comparisonProofs?.get(aliases[index]!);
          if (comparison) mappedComparisons.set(name, comparison);
          const expression = source.metricExpressions?.get(aliases[index]!);
          if (expression) mappedExpressions.set(name, expression);
          mapped.set(name, source.columns.get(aliases[index]!) ?? new Set());
          mappedAggregations.set(name, source.metricAggregations?.get(aliases[index]!) ?? new Set());
          if (source.uniqueColumns?.has(aliases[index]!)) mappedUnique.add(name);
          const direct = source.directColumns?.get(aliases[index]!);
          if (direct) mappedDirect.set(name, direct);
          const type = source.types?.get(aliases[index]!);
          if (type) mappedTypes.set(name, type);
          mappedClassifications.set(name, source.classifications?.get(aliases[index]!) ?? 'INTERNAL');
        });
        ctes.set(cte.ctename, { columns: mapped, temporalDimensions: mappedTemporal, grainProofs: mappedGrains, windowProofs: mappedWindows, comparisonProofs: mappedComparisons, metricExpressions: mappedExpressions, metricAggregations: mappedAggregations, types: mappedTypes, classifications: mappedClassifications, relations: source.relations, periodLineage: source.periodLineage, uniqueColumns: mappedUnique, directColumns: mappedDirect });
      }
    }

    const scope: Scope = { aliases: new Map(), ctes, usingColumns: new Set() };
    const sources: Source[] = [];
    if (!Array.isArray(select.fromClause) || !select.fromClause.length) fail('SQL_SOURCE_REQUIRED', 'fromClause', 'SelectStmt');
    if (select.fromClause.length !== 1) fail('SQL_CROSS_JOIN_NOT_ALLOWED');
    for (const item of select.fromClause) sources.push(readFrom(item, scope, depth + 1));
    // A later filter changes the aggregate population, which the contract cannot assign to a separate stage.
    if (select.whereClause !== undefined && sources.some((source) => source.grainProofs?.size))
      fail('SQL_SEMANTIC_GRAIN_MISMATCH');

    verifyPeriodWhere(select.whereClause, scope);
    const targetList = select.targetList;
    if (!Array.isArray(targetList) || targetList.length < 1 || targetList.length > MAX_COLUMNS) fail('SQL_PROJECTION_INVALID');
    const names = queryOutputNames(select);
    const nonemptyNames = names.filter(Boolean);
    if (names.some((name) => Boolean(name) && !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) || new Set(nonemptyNames).size !== nonemptyNames.length)
      fail('SQL_OUTPUT_ALIAS_REQUIRED', 'targetList', 'ResTarget');
    const aliases = new Set(names);
    for (const [index, target] of targetList.entries()) {
      const item = oneNode(target);
      if (item?.[0] !== 'ResTarget' || !item[1].name) fail('SQL_OUTPUT_ALIAS_REQUIRED', `targetList[${index}]`, item?.[0] ?? 'ResTarget');
      visitExpression(item[1].val, scope, new Set(), depth + 1, `targetList.${safePath(item[1].name)}`);
      const origins = expressionOrigins(item[1].val, scope);
      if (aggregatesUnitDependentMeasure(item[1].val, scope) &&
          !hasUnitGrouping(select.groupClause, scope) && !hasSingleUnitFilter(select.whereClause, scope))
        fail('SQL_MEASURE_UNIT_SCOPE_REQUIRED', safePath(item[1].name));
      if (finalOutput && [...origins].some(isProtectedOrigin) && !isAuthorizedIdentityAggregate(item[1].val, origins, scope))
        fail('SQL_PROTECTED_COLUMN_PROJECTION', safePath(item[1].name), 'ResTarget');
      assertNoMultipliedAggregate(item[1].val, scope);
    }
    scope.outputOrigins = new Map(names.map((name, index) => [name, expressionOrigins(targetList[index]!.ResTarget.val, scope)]));
    if (select.whereClause !== undefined) {
      visitExpression(select.whereClause, scope, new Set(), depth + 1);
      if (expressionHasProtectedOrigin(select.whereClause, scope, aliases)) fail('SQL_PERSONAL_FILTER_NOT_ALLOWED', 'whereClause', 'WhereClause');
    }
    if (select.havingClause !== undefined) {
      visitExpression(select.havingClause, scope, aliases, depth + 1);
      if (expressionHasProtectedOrigin(select.havingClause, scope, aliases)) fail('SQL_PERSONAL_FILTER_NOT_ALLOWED', 'havingClause', 'HavingClause');
    }
    if (select.groupClause !== undefined) {
      visitExpression(select.groupClause, scope, aliases, depth + 1);
      if (finalOutput && expressionHasProtectedOrigin(select.groupClause, scope, aliases)) fail('SQL_PERSONAL_GROUPING_NOT_ALLOWED', 'groupClause', 'GroupClause');
    }
    for (const key of ['distinctClause', 'windowClause']) if (select[key] !== undefined) {
      if (key === 'windowClause') fail('SQL_SEMANTIC_OPERATION_UNSUPPORTED');
      visitExpression(select[key], scope, aliases, depth + 1);
      if (finalOutput && expressionHasProtectedOrigin(select[key], scope, aliases)) fail('SQL_PERSONAL_GROUPING_NOT_ALLOWED', key, key === 'distinctClause' ? 'DistinctClause' : 'WindowDef');
    }
    if (select.sortClause !== undefined) {
      visitExpression(select.sortClause, scope, aliases, depth + 1);
      if (finalOutput && expressionHasProtectedOrigin(select.sortClause, scope, aliases)) fail('SQL_PERSONAL_SORT_NOT_ALLOWED', 'sortClause', 'SortClause');
    }
    if (select.limitCount !== undefined) {
      const limit = validateLimit(select.limitCount, parameters, usedParams, MAX_ROWS, 'limitCount');
      if (finalOutput) finalResultLimit = limit;
    }
    else if (requireLimit) fail('SQL_RESULT_LIMIT_REQUIRED');
    if (select.limitOffset !== undefined) validateLimit(select.limitOffset, parameters, usedParams, 1_000, 'limitOffset', true);
    const directColumns = new Map<string, string>();
    const uniqueColumns = new Set<string>();
    for (const [index, name] of names.entries()) {
      const ref = directReference(targetList[index]!.ResTarget.val, scope);
      if (!ref) continue;
      const origin = ref.source.directColumns?.get(ref.column);
      if (origin) directColumns.set(name, origin);
      if (scope.aliases.size === 1 && !select.groupClause && !select.havingClause &&
          !targetList.some((target: unknown) => containsAggregate(target)) && ref.source.uniqueColumns?.has(ref.column)) uniqueColumns.add(name);
      const grouped = (select.groupClause ?? []).some((item: unknown) => dimensionKey(item, scope) === dimensionKey(targetList[index]!.ResTarget.val, scope));
      if (grouped) uniqueColumns.add(name);
    }
    verifyContractFilters(select.whereClause, scope);
    return {
      directColumns, uniqueColumns,
      groupDimensions: new Set([
        ...(select.groupClause ?? []).map((item: unknown) => dimensionKey(item, scope)).filter((key: unknown): key is string => typeof key === 'string'),
        ...names.flatMap((name, index) => {
          const ref = directReference(targetList[index]!.ResTarget.val, scope);
          return ref?.source.uniqueColumns?.has(ref.column)
            ? [ref.source.temporalDimensions?.get(ref.column) ?? ref.source.directColumns?.get(ref.column)].filter((key): key is string => Boolean(key)) : [];
        }),
      ]),
      periodLineage: [...scope.aliases.values()].flatMap(source => source.periodLineage ?? []),
      temporalDimensions: new Map(names.flatMap((name, index): Array<[string, string]> => {
        const key = dimensionKey(targetList[index]!.ResTarget.val, scope);
        return key?.startsWith('date_trunc:') ? [[name, key]] : [];
      })),
      grainProofs: new Map(names.flatMap((name, index): Array<[string, MetricGrain]> => {
        const proof = !finalOutput && select.limitCount !== undefined ? undefined : grainProof(targetList[index]!.ResTarget.val, scope, select);
        return proof ? [[name, proof]] : [];
      })),
      windowProofs: new Map(names.flatMap((name, index): Array<[string, string]> => {
        const proof = windowProof(targetList[index]!.ResTarget.val, scope);
        return proof ? [[name, proof]] : [];
      })),
      comparisonProofs: new Map(names.flatMap((name, index): Array<[string, string]> => {
        const proof = comparisonProof(targetList[index]!.ResTarget.val, scope);
        return proof ? [[name, proof]] : [];
      })),
      metricExpressions: new Map(names.flatMap((name, index): Array<[string, string]> => {
        const value = targetList[index]!.ResTarget.val;
        const declared = contract.operations.some((operation) => operation.kind === 'expression' && operation.output === name);
        if (declared && !expressionMetricContextsCompatible(value, scope)) fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
        const proof = metricExpression(value, scope);
        return proof ? [[name, proof]] : [];
      })),
      metricAggregations: new Map(names.map((name, index) => [name, metricAggregations(targetList[index]!.ResTarget.val, scope)])),
      columns: new Map(names.map((name, index) => [name, expressionOrigins(targetList[index]!.ResTarget.val, scope)])),
      types: new Map(names.map((name, index) => [name, inferType(targetList[index]!.ResTarget.val, scope, schema)])),
      classifications: new Map(names.map((name, index) => [name, expressionClassification(targetList[index]!.ResTarget.val, scope)])),
      relations: new Set(sources.flatMap((source) => [...(source.relations ?? [])])),
    };
  };

  const rootSource = validateSelect(root.SelectStmt, { aliases: new Map(), ctes: new Map(), usingColumns: new Set() }, 0, true, true);
  const windowOperations = contract.operations.filter((operation) => operation.kind === 'window');
  const windowProofs = rootSource.windowProofs ?? new Map();
  if (windowProofs.size !== windowOperations.length || windowOperations.some((operation) =>
    windowProofs.get(operation.output) !== windowOperationKey(operation))) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
  for (const ranking of contract.operations.filter((operation) => operation.kind === 'ranking')) {
    if (rootSource.classifications?.get(ranking.measureOutput) !== 'AGGREGATE' ||
        !(rootSource.metricAggregations?.get(ranking.measureOutput)?.size || rootSource.grainProofs?.has(ranking.measureOutput)))
      fail('SQL_SEMANTIC_RANKING_MISMATCH');
  }
  for (const comparison of contract.operations.filter((operation) => operation.kind === 'comparison')) {
    if (rootSource.comparisonProofs?.get(comparison.output) !== comparisonOperationKey(comparison))
      fail('SQL_SEMANTIC_COMPARISON_MISMATCH');
    for (const [periodId, output] of [[comparison.baselinePeriodId, comparison.baselineOutput], [comparison.targetPeriodId, comparison.targetOutput]] as const) {
      const proofs = rootSource.metricAggregations?.get(output) ?? new Set<string>();
      if (!proofs.has(`${comparison.operation}:${comparison.measure}:${periodId}`) ||
          !contract.result.periodOutputs.some((mapping) => mapping.periodId === periodId && mapping.output === output))
        fail('SQL_SEMANTIC_PERIOD_MISMATCH');
    }
  }
  const sortProof: Array<{ output: string; direction: 'asc' | 'desc' }> = (root.SelectStmt.sortClause ?? []).map((item: unknown) => {
    const pair = oneNode(item);
    if (pair?.[0] !== 'SortBy' || pair[1].sortby_nulls !== 'SORTBY_NULLS_DEFAULT') fail('SQL_SEMANTIC_ORDERING_MISMATCH');
    const ref = oneNode(pair[1].node);
    const fields = ref?.[0] === 'ColumnRef' ? (ref[1].fields ?? []).map(str) : [];
    const output = fields.length === 1 ? fields[0] : undefined;
    const direction = pair[1].sortby_dir === 'SORTBY_DESC' ? 'desc'
      : ['SORTBY_ASC', 'SORTBY_DEFAULT'].includes(pair[1].sortby_dir) ? 'asc' : undefined;
    if (!output || !direction) fail('SQL_SEMANTIC_ORDERING_MISMATCH');
    return { output, direction };
  });
  if (sortProof.length !== contract.ordering.length || sortProof.some(({ output, direction }, index) =>
    contract.ordering[index]?.output !== output || contract.ordering[index]?.direction !== direction))
    fail('SQL_SEMANTIC_ORDERING_MISMATCH');
  if (usedParams.size !== parameters.length || [...usedParams].some((index) => !usedParams.has(index))) fail('SQL_PARAMETER_COUNT_MISMATCH');
  for (let i = 1; i <= parameters.length; i++) if (!usedParams.has(i)) fail('SQL_PARAMETER_COUNT_MISMATCH');
  for (const period of requiredPeriods) {
    const scans = periodScans.filter(scan => scan.id === period.id && scan.column === period.column);
    const lineage = (rootSource.periodLineage ?? []).filter(scan => scan.id === period.id && scan.column === period.column);
    if (scans.length !== 1 || lineage.length !== 1 || lineage[0] !== scans[0] || !lineage[0]?.matched)
      fail('SQL_SEMANTIC_PERIOD_MISMATCH');
  }
  const projectedOrigins = new Set([...rootSource.columns.values()].flatMap((origins) => [...origins]));
  for (const measure of requiredMeasures) {
    const separator = measure.lastIndexOf(".");
    const column = schema[measure.slice(0, separator)]?.columns[measure.slice(separator + 1)];
    if (!column || column.classification !== "AGGREGATE" || !column.selectable || !projectedOrigins.has(measure))
      fail("SQL_SEMANTIC_METRIC_MISMATCH");
  }
  const provenAggregations = unionOrigins([...(rootSource.metricAggregations?.values() ?? [])]);
  for (const requirement of requiredAggregations) {
    if (!requiredMeasures.includes(requirement.measure) || !METRIC_AGGREGATIONS.includes(requirement.operation) ||
        !provenAggregations.has(`${requirement.operation}:${requirement.measure}`)) fail('SQL_SEMANTIC_AGGREGATION_MISMATCH');
  }
  for (const operation of contract.operations) if (operation.kind === 'count') {
    const proofs = rootSource.metricAggregations?.get(operation.output) ?? new Set<string>();
    const expected = operation.distinctMeasure ? `count_distinct:${operation.distinctMeasure}` : 'count:*';
    if (!proofs.has(expected)) fail('SQL_SEMANTIC_AGGREGATION_MISMATCH');
  }
  const expressionProofs = new Set(rootSource.metricExpressions?.values());
  if (requiredExpressions.length > 8) fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
  for (const expression of requiredExpressions) {
    const proof = expectedExpression(expression, 0);
    expressionUnit(expression);
    if (!('operator' in expression) || !expressionContainsMeasure(expression) || !expressionProofs.has(proof))
      fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
  }
  if (requiredGrains.length > 8) fail('SQL_SEMANTIC_GRAIN_MISMATCH');
  for (const requirement of requiredGrains) {
    if (!requiredMeasures.includes(requirement.measure) || !requirement.stages.length || requirement.stages.length > 3 ||
        ![...(rootSource.grainProofs?.values() ?? [])].some((proof) => grainKey(proof) === grainKey(requirement)))
      fail('SQL_SEMANTIC_GRAIN_MISMATCH');
  }
  if (matchedContractFilters.size !== contract.filters.length) fail('SQL_SEMANTIC_FILTER_MISMATCH');
  for (const dimension of contract.dimensions) {
    const expected = dimension.bucket === 'none' ? dimension.source : `date_trunc:${dimension.bucket}:${dimension.source}`;
    const outputIdentity = rootSource.temporalDimensions?.get(dimension.output) ?? rootSource.directColumns?.get(dimension.output);
    if (outputIdentity !== expected || !rootSource.groupDimensions?.has(expected)) fail('SQL_SEMANTIC_DIMENSION_MISMATCH');
  }
  if (contract.result.cardinality === 'scalar' && contract.result.groupKeys.length ||
      contract.result.cardinality === 'grouped' && !contract.result.groupKeys.length)
    fail('SQL_SEMANTIC_RESULT_GRAIN_MISMATCH');
  if (contract.result.cardinality === 'scalar' && rootSource.groupDimensions?.size ||
      contract.result.cardinality === 'grouped' && rootSource.groupDimensions?.size !== contract.result.groupKeys.length)
    fail('SQL_SEMANTIC_RESULT_GRAIN_MISMATCH');
  if (contract.result.cardinality === 'top_n' && contract.result.groupKeys.some((key) => {
    const dimension = contract.dimensions.find(({ output }) => output === key);
    const identity = dimension && (dimension.bucket === 'none' ? dimension.source : `date_trunc:${dimension.bucket}:${dimension.source}`);
    return !identity || !rootSource.groupDimensions?.has(identity);
  })) fail('SQL_SEMANTIC_RESULT_GRAIN_MISMATCH');
  if (contract.result.groupKeys.some((key) => !contract.dimensions.some((dimension) => dimension.output === key)))
    fail('SQL_SEMANTIC_RESULT_GRAIN_MISMATCH');
  const targetList = root.SelectStmt.targetList as any[];
  const columns = targetList.map((entry) => {
    const target = entry.ResTarget as Node;
    const name = String(target.name);
    const inferred = rootSource.types?.get(name) ?? { type: 'string' };
    const origins = rootSource.columns.get(name) ?? new Set<string>();
    return {
      name,
      type: inferred.type,
      ...(inferred.format ? { format: inferred.format } : {}),
      classification: rootSource.classifications?.get(name) ?? 'INTERNAL',
    };
  });
  if (contract.result.requiredOutputs.length) {
    const expectedOutputs = contract.result.requiredOutputs.map(({ name }) => name);
    if (expectedOutputs.length !== columns.length || expectedOutputs.some((name, index) => columns[index]?.name !== name))
      fail('SQL_SEMANTIC_OUTPUT_MISMATCH');
    if (contract.result.requiredOutputs.some((output, index) => {
      const actual = columns[index]!;
      return output.type === 'number' || output.type === 'integer' ? !['number', 'integer'].includes(actual.type)
        : output.type === 'date' ? actual.type !== 'string'
          : actual.type !== output.type;
    })) fail('SQL_SEMANTIC_OUTPUT_TYPE_MISMATCH');
  }
  if (finalResultLimit !== contract.result.limit.rows) fail('SQL_SEMANTIC_RESULT_LIMIT_MISMATCH');
  if (finalResultLimit === undefined) fail('SQL_RESULT_LIMIT_REQUIRED');
  return { sql, parameters, limit: finalResultLimit, columns };

  function readFrom(value: unknown, scope: Scope, depth: number): Source {
    if (depth > MAX_AST_DEPTH) fail('SQL_AST_DEPTH_EXCEEDED');
    const current = oneNode(value);
    if (!current) fail('SQL_FROM_FORM_NOT_ALLOWED');
    const [kind, node] = current;
    if (kind === 'RangeVar') {
      if (node.alias?.colnames?.length) fail('SQL_SOURCE_COLUMN_ALIAS_NOT_ALLOWED');
      if (node.catalogname || node.schemaname && node.schemaname !== 'public' && node.schemaname !== 'report_assistant') fail('SQL_SCHEMA_NOT_ALLOWED');
      const tableName = String(node.relname ?? '');
      const cte = !node.schemaname ? scope.ctes.get(tableName) : undefined;
      if (cte) {
        const alias = String(node.alias?.aliasname ?? tableName);
        if (scope.aliases.has(alias)) fail('SQL_ALIAS_DUPLICATE');
        const reference = { ...cte };
        scope.aliases.set(alias, reference);
        return reference;
      }
      const relation = `${node.schemaname ?? ''}.${tableName}`;
      const metadata = schema[relation];
      if (!node.schemaname || !ALLOWED_RELATIONS.has(relation) || !metadata) fail('SQL_RELATION_NOT_ALLOWED', safePath(relation));
      const lineage = requiredPeriods.filter(period => period.column.startsWith(relation + '.'))
        .map(period => ({ id: period.id, column: period.column, matched: false }));
      periodScans.push(...lineage);
      const columns = new Map(Object.entries(metadata.columns).map(([name]) => [name, new Set([`${relation}.${name}`])]));
      const types = new Map(Object.entries(metadata.columns).map(([name, column]) => [name, {
        type: /date|timestamp/i.test(column.type) ? 'string' : /int|numeric|decimal|real|double/i.test(column.type) ? 'number' : /bool/i.test(column.type) ? 'boolean' : 'string',
        ...( /date|timestamp/i.test(column.type) ? { format: 'date-time' } : {}),
      }]));
      const uniqueColumns = new Set<string>();
      for (const rule of relationships) for (const origin of rule.columns.split('=')) {
        if (origin.startsWith(`${relation}.`) && (rule.cardinality === 'one-to-one' || rule.one === relation))
          uniqueColumns.add(origin.slice(relation.length + 1));
      }
      const source: Source = { physicalRelation: relation, periodLineage: lineage, columns, types, uniqueColumns, directColumns: new Map([...columns.keys()].map((name) => [name, `${relation}.${name}`])), classifications: new Map([...columns.keys()].map((name) => [name, 'INTERNAL' as const])), relations: new Set([relation]) };
      const alias = String(node.alias?.aliasname ?? tableName);
      if (scope.aliases.has(alias)) fail('SQL_ALIAS_DUPLICATE');
      scope.aliases.set(alias, source);
      return source;
    }
    if (kind === 'RangeSubselect') {
      if (!node.alias?.aliasname) fail('SQL_SUBQUERY_ALIAS_REQUIRED');
      if (node.alias.colnames?.length || node.lateral) fail('SQL_SUBQUERY_FORM_NOT_ALLOWED');
      const queryPair = oneNode(node.subquery);
      if (queryPair?.[0] !== 'SelectStmt') fail('SQL_SUBQUERY_FORM_NOT_ALLOWED');
      const childScope: Scope = node.lateral ? scope : { aliases: new Map(), ctes: scope.ctes, usingColumns: new Set<string>() };
      const source = validateSelect(queryPair[1], childScope, depth + 1, false, false);
      const alias = String(node.alias.aliasname);
      if (scope.aliases.has(alias)) fail('SQL_ALIAS_DUPLICATE');
      scope.aliases.set(alias, source);
      return source;
    }
    if (kind === 'JoinExpr') {
      if (node.isNatural || !node.larg || !node.rarg) fail('SQL_JOIN_FORM_NOT_ALLOWED');
      const leftScope: Scope = { aliases: new Map(), ctes: scope.ctes, usingColumns: new Set() };
      const rightScope: Scope = { aliases: new Map(), ctes: scope.ctes, usingColumns: new Set() };
      const left = readFrom(node.larg, leftScope, depth + 1);
      const right = readFrom(node.rarg, rightScope, depth + 1);
      if ([...leftScope.aliases.keys()].some((alias) => rightScope.aliases.has(alias)) || node.alias || node.join_using_alias) fail('SQL_ALIAS_DUPLICATE');
      const joined: Scope = { aliases: new Map([...leftScope.aliases, ...rightScope.aliases]), ctes: scope.ctes, usingColumns: new Set() };
      const relationshipPairs: Array<[string, string]> = [];
      for (const using of (node.usingClause ?? []).map(str)) {
        if (!using || !left.columns.has(using) || !right.columns.has(using)) fail('SQL_JOIN_USING_INVALID');
        joined.usingColumns.add(using);
        if (!left.directColumns?.has(using) || !right.directColumns?.has(using) || !right.uniqueColumns?.has(using)) fail('SQL_JOIN_UNIQUENESS_NOT_PROVEN', 'usingClause', 'JoinExpr');
        const leftOrigins = left.columns.get(using)!;
        const rightOrigins = right.columns.get(using)!;
        if (leftOrigins.size !== 1 || rightOrigins.size !== 1) fail('SQL_JOIN_USING_AMBIGUOUS');
        relationshipPairs.push([[...leftOrigins][0]!, [...rightOrigins][0]!]);
      }
      if (node.quals) {
        const pairs = joinEqualityPairs(node.quals, joined, leftScope, rightScope);
        if (!pairs?.length) fail('SQL_JOIN_PREDICATE_NOT_ALLOWED', 'quals', 'JoinExpr');
        relationshipPairs.push(...pairs);
      }
      if (!relationshipPairs.length || relationshipPairs.some(([a, b]) => !verifiedJoins.has(pair(a, b))))
        fail('SQL_JOIN_RELATIONSHIP_NOT_VERIFIED', 'quals', 'JoinExpr');
      for (const [a, b] of relationshipPairs) {
        assertJoinCardinality(a, b, node.jointype, left, right);
        const rightKey = [...(right.directColumns ?? [])].find(([column, origin]) =>
          (origin === a || origin === b) && right.uniqueColumns?.has(column));
        if (!rightKey) fail('SQL_JOIN_UNIQUENESS_NOT_PROVEN', 'quals', 'JoinExpr');
      }
      if (node.quals) visitExpression(node.quals, joined, new Set(), depth + 1);
      // A unique right key protects left rows, not right-side measures.
      // Only a single, proven unique left source can establish the reverse guarantee.
      const reverseUnique = leftScope.aliases.size === 1 && relationshipPairs.some(([a, b]) =>
        [...(left.directColumns ?? [])].some(([column, origin]) => (origin === a || origin === b) && left.uniqueColumns?.has(column)));
      if (!reverseUnique) for (const source of rightScope.aliases.values()) source.multiplied = true;
      scope.aliases = joined.aliases;
      for (const name of joined.usingColumns) scope.usingColumns.add(name);
      return combineColumns(left, right, joined.usingColumns);
    }
    fail('SQL_FROM_FORM_NOT_ALLOWED', safePath(kind));
  }

  function verifyPeriodWhere(value: unknown, scope: Scope): void {
    if (!requiredPeriods.length || value === undefined) return;
    const conjuncts = (item: unknown): unknown[] => {
      const node = oneNode(item);
      return node?.[0] === 'BoolExpr' && node[1].boolop === 'AND_EXPR' && Array.isArray(node[1].args)
        ? node[1].args.flatMap(conjuncts) : [item];
    };
    for (const period of requiredPeriods) {
      let lower = 0, upper = 0;
      let matchedScan: PeriodScan | undefined;
      for (const item of conjuncts(value)) {
        if (!expressionOrigins(item, scope).has(period.column)) continue;
        const expr = oneNode(item);
        if (expr?.[0] !== 'A_Expr' || expr[1].kind !== 'AEXPR_OP') fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        const ref = directReference(expr[1].lexpr, scope);
        const cast = oneNode(expr[1].rexpr);
        const param = cast?.[0] === 'TypeCast' && typeName(cast[1].typeName) === 'date' ? oneNode(cast[1].arg) : undefined;
        if (!ref || ref.source.directColumns?.get(ref.column) !== period.column || param?.[0] !== 'ParamRef') fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        const scan = ref.source.physicalRelation === period.column.slice(0, period.column.lastIndexOf('.'))
          ? ref.source.periodLineage?.find(entry => entry.column === period.column) : undefined;
        if (!scan || (matchedScan && matchedScan !== scan)) fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        matchedScan = scan;
        const bound = parameters[Number(param[1].number) - 1];
        const op = operatorName(expr[1]);
        if (op === '>=' && bound === period.start) lower++;
        else if (op === '<' && bound === period.endExclusive) upper++;
        else fail('SQL_SEMANTIC_PERIOD_MISMATCH');
      }
      if (lower || upper) {
        if (lower !== 1 || upper !== 1 || !matchedScan || matchedScan.matched) fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        matchedScan.matched = true;
      }
    }
  }
  function periodFilterId(value: unknown, scope: Scope): string | undefined {
    const node = oneNode(value);
    const conjuncts = node?.[0] === 'BoolExpr' && node[1].boolop === 'AND_EXPR' && Array.isArray(node[1].args)
      ? node[1].args : [value];
    if (conjuncts.length !== 2) return undefined;
    for (const period of requiredPeriods) {
      let lower = 0;
      let upper = 0;
      let scan: PeriodScan | undefined;
      let mismatched = false;
      for (const item of conjuncts) {
        const expression = oneNode(item);
        if (expression?.[0] !== 'A_Expr' || expression[1].kind !== 'AEXPR_OP') fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        const ref = directReference(expression[1].lexpr, scope);
        const cast = oneNode(expression[1].rexpr);
        const param = cast?.[0] === 'TypeCast' && typeName(cast[1].typeName) === 'date' ? oneNode(cast[1].arg) : undefined;
        if (!ref || param?.[0] !== 'ParamRef') fail('SQL_SEMANTIC_PERIOD_MISMATCH');
        if (ref.source.directColumns?.get(ref.column) !== period.column) { mismatched = true; break; }
        const periodScan = ref.source.periodLineage?.find((entry) => entry.id === period.id && entry.column === period.column);
        if (!periodScan || scan && scan !== periodScan) { mismatched = true; break; }
        scan = periodScan;
        const bound = parameters[Number(param[1].number) - 1];
        const operator = operatorName(expression[1]);
        if (operator === '>=' && bound === period.start) lower++;
        else if (operator === '<' && bound === period.endExclusive) upper++;
        else { mismatched = true; break; }
      }
      if (!mismatched && lower === 1 && upper === 1 && scan) {
        scan.matched = true;
        return period.id;
      }
    }
    return undefined;
  }
  function verifyContractFilters(value: unknown, scope: Scope): void {
    if (value === undefined) return;
    const conjuncts = (item: unknown): unknown[] => {
      const node = oneNode(item);
      return node?.[0] === 'BoolExpr' && node[1].boolop === 'AND_EXPR' && Array.isArray(node[1].args)
        ? node[1].args.flatMap(conjuncts) : [item];
    };
    for (const item of conjuncts(value)) {
      const expr = oneNode(item);
      if (expr?.[0] !== 'A_Expr') fail('SQL_SEMANTIC_FILTER_UNSUPPORTED');
      const ref = directReference(expr[1].lexpr, scope);
      if (!ref) continue;
      const column = ref.source.directColumns?.get(ref.column);
      if (requiredPeriods.some((period) => period.column === column)) continue;
      const parameterValue = (value: unknown): string | undefined => {
        const cast = oneNode(value);
        const param = cast?.[0] === 'TypeCast' ? oneNode(cast[1].arg) : cast;
        if (param?.[0] !== 'ParamRef') return undefined;
        const bound = parameters[Number(param[1].number) - 1];
        return typeof bound === 'string' ? bound : undefined;
      };
      const kind = expr[1].kind;
      let index = -1;
      if (kind === 'AEXPR_OP') {
        const value = parameterValue(expr[1].rexpr);
        if (value === undefined) fail('SQL_SEMANTIC_FILTER_MISMATCH');
        const operator = operatorName(expr[1]);
        index = contract.filters.findIndex((filter, filterIndex) => !matchedContractFilters.has(filterIndex) &&
          filter.column === column && 'value' in filter && filter.operator === operator && filter.value === value);
      } else if (kind === 'AEXPR_IN' && operatorName(expr[1]) === '=') {
        const list = oneNode(expr[1].rexpr);
        const values = list?.[0] === 'List' && Array.isArray(list[1].items) ? list[1].items.map(parameterValue) : [];
        if (!values.length || values.some((value: string | undefined) => value === undefined)) fail('SQL_SEMANTIC_FILTER_MISMATCH');
        index = contract.filters.findIndex((filter, filterIndex) => !matchedContractFilters.has(filterIndex) &&
          filter.column === column && filter.operator === 'in' && JSON.stringify(filter.values) === JSON.stringify(values));
      } else if (kind === 'AEXPR_BETWEEN') {
        const list = oneNode(expr[1].rexpr);
        const values = list?.[0] === 'List' && Array.isArray(list[1].items) ? list[1].items.map(parameterValue) : [];
        if (values.length !== 2 || values.some((value: string | undefined) => value === undefined)) fail('SQL_SEMANTIC_FILTER_MISMATCH');
        index = contract.filters.findIndex((filter, filterIndex) => !matchedContractFilters.has(filterIndex) &&
          filter.column === column && filter.operator === 'between' && filter.lower === values[0] && filter.upper === values[1]);
      } else fail('SQL_SEMANTIC_FILTER_UNSUPPORTED');
      if (index < 0) fail('SQL_SEMANTIC_FILTER_MISMATCH');
      matchedContractFilters.add(index);
    }
  }
  function grainKey(proof: MetricGrain): string {
    return JSON.stringify([proof.measure, proof.stages.map(stage => [stage.operation, [...stage.dimensions].sort()])]);
  }
  function windowOperationKey(operation: Extract<AtomicSqlSemanticContract['operations'][number], { kind: 'window' }>): string {
    return JSON.stringify([operation.function, operation.operand, operation.partitionBy, operation.orderBy, operation.frame, operation.adjacency]);
  }
  function comparisonOperationKey(
    operation: Extract<AtomicSqlSemanticContract['operations'][number], { kind: 'comparison' }>,
  ): string {
    return JSON.stringify([operation.calculation, operation.targetOutput, operation.baselineOutput]);
  }
  function comparisonProof(value: unknown, scope: Scope): string | undefined {
    const ref = directReference(value, scope);
    if (ref) return ref.source.comparisonProofs?.get(ref.column);
    const current = oneNode(value);
    if (current?.[0] !== 'A_Expr' || current[1].kind !== 'AEXPR_OP') return undefined;
    const referenceName = (input: unknown) => {
      let value = input;
      let item = oneNode(value);
      while (item?.[0] === 'TypeCast') { value = item[1].arg; item = oneNode(value); }
      return directReference(value, scope)?.column;
    };
    const operation = operatorName(current[1]);
    const comparisons = contract.operations.filter((item) => item.kind === 'comparison');
    if (operation === '-') {
      const left = referenceName(current[1].lexpr);
      const right = referenceName(current[1].rexpr);
      const comparison = comparisons.find((item) => item.calculation === 'absolute_difference');
      if (!comparison) return undefined;
      return left === comparison.targetOutput && right === comparison.baselineOutput
        ? comparisonOperationKey(comparison) : undefined;
    }
    if (operation !== '*') return undefined;
    const sides = [current[1].lexpr, current[1].rexpr];
    const ratioSide = sides.find((side) => !numericParameter(side, '100'));
    if (!ratioSide || !sides.some((side) => numericParameter(side, '100'))) return undefined;
    const ratio = oneNode(ratioSide);
    if (ratio?.[0] !== 'A_Expr' || operatorName(ratio[1]) !== '/') return undefined;
    let difference = oneNode(ratio[1].lexpr);
    while (difference?.[0] === 'TypeCast') difference = oneNode(difference[1].arg);
    const zeroGuard = oneNode(ratio[1].rexpr);
    if (difference?.[0] !== 'A_Expr' || operatorName(difference[1]) !== '-' ||
        zeroGuard?.[0] !== 'A_Expr' || zeroGuard[1].kind !== 'AEXPR_NULLIF' || !numericParameter(zeroGuard[1].rexpr, '0')) return undefined;
    const comparison = comparisons.find((item) => item.calculation === 'percentage_change');
    if (!comparison) return undefined;
    const actualTarget = referenceName(difference[1].lexpr);
    const actualBaseline = referenceName(difference[1].rexpr);
    const guardedBaseline = referenceName(zeroGuard[1].lexpr);
    return actualTarget === comparison.targetOutput && actualBaseline === comparison.baselineOutput && guardedBaseline === comparison.baselineOutput
      ? comparisonOperationKey(comparison) : undefined;
  }
  function windowProof(value: unknown, scope: Scope): string | undefined {
    const ref = directReference(value, scope);
    if (ref) return ref.source.windowProofs?.get(ref.column);
    const call = oneNode(value);
    if (call?.[0] !== 'FuncCall' || !call[1].over) return undefined;
    const node = call[1];
    const fn = functionName(node);
    const allowed = ['lag', 'lead', 'rank', 'dense_rank', 'row_number', 'sum', 'avg', 'count'];
    if (!allowed.includes(fn) || node.agg_distinct || node.agg_filter || node.agg_order || node.agg_within_group ||
        node.agg_star || !record(node.over)) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
    const noOperand = ['rank', 'dense_rank', 'row_number'].includes(fn);
    if ((noOperand && node.args?.length) || (!noOperand && node.args?.length !== 1)) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
    const operandRef = noOperand ? undefined : directReference(node.args[0], scope);
    if (!noOperand && !operandRef) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
    if (['sum', 'avg', 'count'].includes(fn)) {
      const grain = operandRef?.source.grainProofs?.get(operandRef.column);
      if (!grain || !contract.operations.some((operation) => operation.kind === 'aggregate' &&
        grainKey({ measure: operation.measure, stages: operation.stages }) === grainKey(grain)))
        fail('SQL_SEMANTIC_WINDOW_MISMATCH');
    }
    const partitionBy = (node.over.partitionClause ?? []).map((item: unknown) => {
      const partition = directReference(item, scope);
      if (!partition) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
      return partition.column;
    });
    const orderBy = (node.over.orderClause ?? []).map((item: unknown) => {
      const sort = oneNode(item);
      if (sort?.[0] !== 'SortBy' || sort[1].sortby_nulls !== 'SORTBY_NULLS_DEFAULT') fail('SQL_SEMANTIC_WINDOW_MISMATCH');
      const order = directReference(sort[1].node, scope);
      const direction = sort[1].sortby_dir === 'SORTBY_DESC' ? 'desc'
        : ['SORTBY_ASC', 'SORTBY_DEFAULT'].includes(sort[1].sortby_dir) ? 'asc' : undefined;
      if (!order || !direction) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
      return { dimension: order.column, direction };
    });
    const frame = node.over.frameOptions === 1058 ? 'default'
      : node.over.frameOptions === 1077 ? 'running'
        : node.over.frameOptions === 309 ? 'whole_partition' : undefined;
    if (!frame) fail('SQL_SEMANTIC_WINDOW_MISMATCH');
    const proof = {
      function: fn, operand: operandRef?.column ?? null, partitionBy,
      orderBy, frame, adjacency: 'none',
    };
    return JSON.stringify([proof.function, proof.operand, proof.partitionBy, proof.orderBy, proof.frame, proof.adjacency]);
  }
  function dimensionKey(value: unknown, scope: Scope): string | undefined {
    const ref = directReference(value, scope);
    if (ref) return ref.source.temporalDimensions?.get(ref.column) ?? ref.source.directColumns?.get(ref.column);
    const call = oneNode(value);
    if (call?.[0] !== 'FuncCall' || functionName(call[1]) !== 'date_trunc') return undefined;
    const node = call[1];
    if (node.args?.length !== 2 || node.over || node.agg_filter || node.agg_distinct || node.agg_order || node.agg_star || node.agg_within_group) return undefined;
    const cast = oneNode(node.args[0]);
    if (cast?.[0] !== 'TypeCast' || typeName(cast[1].typeName) !== 'text') return undefined;
    const param = oneNode(cast[1].arg);
    if (param?.[0] !== 'ParamRef') return undefined;
    const period = parameters[Number(param[1].number) - 1];
    if (!period || !['day', 'month', 'quarter', 'year'].includes(period)) return undefined;
    // Explicit timestamp cast on a date column avoids session-timezone semantics.
    const dateCast = oneNode(node.args[1]);
    if (dateCast?.[0] !== 'TypeCast' || !['timestamp', 'timestamp without time zone'].includes(typeName(dateCast[1].typeName))) return undefined;
    const dateRef = directReference(dateCast[1].arg, scope);
    const origin = dateRef?.source.directColumns?.get(dateRef.column);
    if (!origin) return undefined;
    const dot = origin.lastIndexOf('.');
    const column = schema[origin.slice(0, dot)]?.columns[origin.slice(dot + 1)];
    if (!column?.selectable || column.classification !== 'INTERNAL' || (column.databaseType ?? column.type) !== 'date') return undefined;
    return `date_trunc:${period}:${origin}`;
  }
  function grainProof(value: unknown, scope: Scope, select: Node): MetricGrain | undefined {
    // Reject proof through row truncation, DISTINCT or post-aggregation filtering.
    if (select.distinctClause || select.havingClause || select.limitOffset) return undefined;
    const ref = directReference(value, scope);
    if (ref) return !ref.source.multiplied && !select.groupClause ? ref.source.grainProofs?.get(ref.column) : undefined;
    const call = oneNode(value);
    if (call?.[0] !== 'FuncCall') return undefined;
    const node = call[1];
    const operation = functionName(node);
    if (!METRIC_AGGREGATIONS.some(name => name === operation) || node.agg_distinct || node.agg_filter || node.over || node.agg_order || node.agg_within_group || node.args?.length !== 1) return undefined;
    const operand = directReference(node.args[0], scope);
    if (!operand || operand.source.multiplied) return undefined;
    const dimensions = (select.groupClause ?? []).map((item: unknown) => dimensionKey(item, scope));
    if (dimensions.some((item: unknown) => !item) || new Set(dimensions).size !== dimensions.length) return undefined;
    const previous = operand.source.grainProofs?.get(operand.column);
    const measure = previous?.measure ?? operand.source.directColumns?.get(operand.column);
    if (!measure) return undefined;
    if (previous && dimensions.some((item: string) => !previous.stages.at(-1)?.dimensions.includes(item))) return undefined;
    return { measure, stages: [...(previous?.stages ?? []), { operation, dimensions }] };
  }
  function assertNoMultipliedAggregate(value: unknown, scope: Scope): void {
    const current = oneNode(value);
    if (current?.[0] === 'FuncCall' && METRIC_AGGREGATIONS.some(name => name === functionName(current[1]))) {
      const inspect = (item: unknown): boolean => {
        const ref = directReference(item, scope);
        if (ref) return Boolean(ref.source.multiplied);
        if (Array.isArray(item)) return item.some(inspect);
        return record(item) && Object.values(item).some(inspect);
      };
      if (inspect(current[1].args)) fail('SQL_SEMANTIC_GRAIN_FANOUT');
    }
    if (Array.isArray(value)) value.forEach(item => assertNoMultipliedAggregate(item, scope));
    else if (record(value)) Object.values(value).forEach(item => assertNoMultipliedAggregate(item, scope));
  }

  // Dimension algebra is intentionally conservative: unknown business units
  // cannot be used in a proven compound expression. Variance squares units.
  function expressionUnit(expression: MetricExpression, depth = 0): Map<string, number> {
    if (depth > 5 || !record(expression)) fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
    if ('measure' in expression) {
      const unit = ATOMIC_METRIC_UNITS[expression.measure];
      if (!unit) fail('SQL_SEMANTIC_UNIT_UNKNOWN');
      return new Map([[unit, ['variance', 'var_pop', 'var_samp'].includes(expression.operation) ? 2 : 1]]);
    }
    if ('constant' in expression) return new Map();
    const left = expressionUnit(expression.left, depth + 1);
    const right = expressionUnit(expression.right, depth + 1);
    if (expression.operator === '+' || expression.operator === '-') {
      if (left.size !== right.size || [...left].some(([unit, power]) => right.get(unit) !== power))
        fail('SQL_SEMANTIC_UNIT_MISMATCH');
      return left;
    }
    for (const [unit, power] of right) {
      const next = (left.get(unit) ?? 0) + (expression.operator === '/' ? -power : power);
      if (next === 0) left.delete(unit); else left.set(unit, next);
    }
    return left;
  }

  function expectedExpression(expression: MetricExpression, depth: number): string {
    if (depth > 5 || !record(expression)) fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
    if ('measure' in expression) {
      if (!requiredMeasures.includes(expression.measure) || !METRIC_AGGREGATIONS.includes(expression.operation)) fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
      return JSON.stringify([expression.operation, expression.measure]);
    }
    if ('constant' in expression && expression.constant === '100') return '100';
    if ('operator' in expression && ['+', '-', '*', '/'].includes(expression.operator))
      return JSON.stringify([expression.operator, expectedExpression(expression.left, depth + 1), expectedExpression(expression.right, depth + 1)]);
    return fail('SQL_SEMANTIC_EXPRESSION_MISMATCH');
  }
  function expressionContainsMeasure(expression: MetricExpression): boolean {
    if ('measure' in expression) return true;
    return 'operator' in expression && (expressionContainsMeasure(expression.left) || expressionContainsMeasure(expression.right));
  }
  function numericParameter(value: unknown, expected: string): boolean {
    const cast = oneNode(value);
    if (cast?.[0] !== 'TypeCast' || typeName(cast[1].typeName) !== 'numeric') return false;
    const param = oneNode(cast[1].arg);
    return param?.[0] === 'ParamRef' && parameters[Number(param[1].number) - 1] === expected;
  }
  function metricExpression(value: unknown, scope: Scope, depth = 0): string | undefined {
    if (depth > 8) return undefined;
    const ref = directReference(value, scope);
    if (ref) return ref.source.metricExpressions?.get(ref.column);
    const current = oneNode(value);
    if (!current) return undefined;
    const [kind, node] = current;
    if (numericParameter(value, '100')) return '100';
    if (kind === 'TypeCast') return typeName(node.typeName) === 'numeric' ? metricExpression(node.arg, scope, depth + 1) : undefined;
    if (kind === 'FuncCall') {
      const proof = [...metricAggregations(value, scope)][0];
      if (!proof) return undefined;
      const separator = proof.indexOf(':');
      return JSON.stringify([proof.slice(0, separator), proof.slice(separator + 1)]);
    }
    if (kind !== 'A_Expr' || node.kind !== 'AEXPR_OP') return undefined;
    const operator = operatorName(node);
    if (!['+', '-', '*', '/'].includes(operator)) return undefined;
    let right = node.rexpr;
    if (operator === '/') {
      const guard = oneNode(right);
      if (guard?.[0] !== 'A_Expr' || guard[1].kind !== 'AEXPR_NULLIF' || !numericParameter(guard[1].rexpr, '0')) return undefined;
      // Require explicit numeric cast on numerator to avoid integer division.
      const numerator = oneNode(node.lexpr);
      if (numerator?.[0] !== 'TypeCast' || typeName(numerator[1].typeName) !== 'numeric') return undefined;
      right = guard[1].lexpr;
    }
    const left = metricExpression(operator === '/' ? oneNode(node.lexpr)![1].arg : node.lexpr, scope, depth + 1);
    const rhs = metricExpression(right, scope, depth + 1);
    return left && rhs ? JSON.stringify([operator, left, rhs]) : undefined;
  }

  function expressionMetricContextsCompatible(value: unknown, scope: Scope): boolean {
    const metricRefs: Array<{ source: Source; grain?: MetricGrain }> = [];
    let aggregateLeaf = false;
    const visit = (item: unknown) => {
      const current = oneNode(item);
      if (current?.[0] === 'ColumnRef') {
        const ref = directReference(item, scope);
        if (ref?.source.metricExpressions?.has(ref.column))
          metricRefs.push({ source: ref.source, grain: ref.source.grainProofs?.get(ref.column) });
        return;
      }
      if (current?.[0] === 'FuncCall' && METRIC_AGGREGATIONS.some((operation) => operation === functionName(current[1])) && !current[1].over)
        aggregateLeaf = true;
      if (Array.isArray(item)) item.forEach(visit);
      else if (record(item)) Object.values(current ? current[1] : item).forEach(visit);
    };
    visit(value);
    if (aggregateLeaf && metricRefs.length || new Set(metricRefs.map(({ source }) => source)).size > 1) return false;
    if (metricRefs.length > 1 && metricRefs.some(({ grain }) => !grain)) return false;
    const grains = new Set(metricRefs.map(({ grain }) => grain ? grainKey(grain) : 'unaggregated'));
    return grains.size <= 1;
  }

  // Conservative proof: only direct aggregate operands, propagated through direct projections.
  // Do not infer an operation from a filter, CASE condition, or unrelated expression.
  function metricAggregations(value: unknown, scope: Scope): Set<string> {
    const ref = directReference(value, scope);
    if (ref) return new Set(ref.source.metricAggregations?.get(ref.column) ?? []);
    const current = oneNode(value);
    if (current?.[0] !== 'FuncCall') return new Set();
    const node = current[1];
    const operation = functionName(node);
    const periodId = node.agg_filter ? periodFilterId(node.agg_filter, scope) : undefined;
    if (node.agg_filter && !periodId) fail('SQL_SEMANTIC_PERIOD_MISMATCH');
    const periodSuffix = periodId ? `:${periodId}` : '';
    if (operation === 'count' && !node.over && !node.agg_order && !node.agg_within_group) {
      if (node.agg_star && !node.agg_distinct && (!node.args || node.args.length === 0)) return new Set([`count:*${periodSuffix}`]);
      if (node.agg_distinct && node.args?.length === 1) {
        const operand = directReference(node.args[0], scope);
        const origin = operand?.source.directColumns?.get(operand.column);
        return origin ? new Set([`count_distinct:${origin}${periodSuffix}`]) : new Set();
      }
      return new Set();
    }
    if (!METRIC_AGGREGATIONS.some((name) => name === operation) || node.agg_distinct || node.over || node.args?.length !== 1) return new Set();
    const operand = directReference(node.args[0], scope);
    const origin = operand?.source.directColumns?.get(operand.column);
    return origin ? new Set([`${operation}:${origin}${periodSuffix}`]) : new Set();
  }

  function expressionOrigins(value: unknown, scope: Scope, outputAliases = new Set<string>()): Set<string> {
    const current = oneNode(value);
    if (current?.[0] === 'ColumnRef') return resolveColumn(current[1], scope, outputAliases);
    if (Array.isArray(value)) return unionOrigins(value.map((item) => expressionOrigins(item, scope, outputAliases)));
    if (!record(value)) return new Set();
    return unionOrigins(Object.values(current ? current[1] : value).map((item) => expressionOrigins(item, scope, outputAliases)));
  }
  function isProtectedOrigin(origin: string) {
    const dot = origin.lastIndexOf('.');
    return schema[origin.slice(0, dot)]?.columns[origin.slice(dot + 1)]?.classification === 'PERSONAL' ||
      schema[origin.slice(0, dot)]?.columns[origin.slice(dot + 1)]?.selectable === false;
  }
  function expressionHasProtectedOrigin(value: unknown, scope: Scope, outputAliases = new Set<string>()) {
    return [...expressionOrigins(value, scope, outputAliases)].some(isProtectedOrigin);
  }
  function isAuthorizedIdentityAggregate(value: unknown, origins: Set<string>, scope: Scope) {
    const node = oneNode(value);
    if (node?.[0] !== 'FuncCall' || functionName(node[1]) !== 'count' || !node[1].agg_distinct || node[1].agg_star ||
      !Array.isArray(node[1].args) || node[1].args.length !== 1 || origins.size !== 1 || ![...origins].some(isProtectedOrigin)) return false;
    const argument = oneNode(node[1].args[0]);
    return argument?.[0] === 'ColumnRef' && resolveColumn(argument[1], scope, new Set()).size === 1;
  }

  function expressionClassification(value: unknown, scope: Scope): 'INTERNAL' | 'AGGREGATE' {
    if (containsAggregate(value) || [...expressionOrigins(value, scope)].some((origin) => {
      const dot = origin.lastIndexOf('.');
      return schema[origin.slice(0, dot)]?.columns[origin.slice(dot + 1)]?.classification === 'AGGREGATE';
    })) return 'AGGREGATE';
    const current = oneNode(value);
    if (current?.[0] === 'ColumnRef') {
      const fields = (current[1].fields ?? []).map(str).filter(Boolean) as string[];
      const source = fields.length > 1 ? scope.aliases.get(fields.at(-2)!) : [...scope.aliases.values()].find((item) => item.columns.has(fields[0]!));
      return source?.classifications?.get(fields.at(-1)!) ?? 'INTERNAL';
    }
    return 'INTERNAL';
  }

  function inferType(value: unknown, scope: Scope, schema: SqlSchema): { type: string; format?: string } {
    const current = oneNode(value);
    if (!current) return { type: 'string' };
    const [kind, node] = current;
    if (kind === 'ColumnRef') {
      const fields = (node.fields ?? []).map(str).filter(Boolean) as string[];
      const source = fields.length > 1 ? scope.aliases.get(fields.at(-2)!) : [...scope.aliases.values()].find((item) => item.columns.has(fields[0]!));
      const knownType = source?.types?.get(fields.at(-1)!);
      if (knownType) return knownType;
      const origins = resolveColumn(node, scope, new Set());
      const origin = [...origins][0];
      if (origin) {
        const dot = origin.lastIndexOf('.');
        const rawType = schema[origin.slice(0, dot)]?.columns[origin.slice(dot + 1)]?.type.toLowerCase() ?? '';
        if (/date|timestamp/.test(rawType)) return { type: 'string', format: 'date-time' };
        if (/int/.test(rawType)) return { type: 'integer' };
        if (/numeric|decimal|real|double/.test(rawType)) return { type: 'number' };
        if (/bool/.test(rawType)) return { type: 'boolean' };
      }
    }
    if (kind === 'TypeCast') {
      const type = typeName(node.typeName);
      return type === 'date' || type.startsWith('timestamp') || type === 'timestamptz'
        ? { type: 'string', format: 'date-time' }
        : type === 'boolean' ? { type: 'boolean' }
          : /int|smallint|bigint/.test(type) ? { type: 'integer' }
            : /numeric|real|double/.test(type) ? { type: 'number' }
            : { type: 'string' };
    }
    if (kind === 'FuncCall') {
      const fn = functionName(node);
      if (fn === 'count' || ['rank', 'dense_rank', 'row_number', 'ntile'].includes(fn)) return { type: 'integer' };
      if (['stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'corr'].includes(fn)) return { type: 'number' };
      if (['sum', 'avg', 'round', 'abs', 'min', 'max'].includes(fn)) return fn === 'min' || fn === 'max'
        ? inferType(node.args?.[0], scope, schema) : { type: 'number' };
      if (fn === 'date_trunc' || fn === 'make_date') return { type: 'string', format: 'date-time' };
      if (['lower', 'upper', 'trim', 'coalesce', 'nullif'].includes(fn)) return inferType(node.args?.[0], scope, schema);
    }
    if (kind === 'A_Expr' && node.kind === 'AEXPR_NULLIF') return inferType(node.lexpr, scope, schema);
    if (kind === 'A_Expr') return ['=', '<>', '!=', '<', '>', '<=', '>=', 'LIKE', 'ILIKE'].includes(operatorName(node))
      ? { type: 'boolean' } : { type: 'number' };
    if (kind === 'BoolExpr' || kind === 'NullTest' || kind === 'BooleanTest') return { type: 'boolean' };
    if (kind === 'CaseExpr') return inferType(node.args?.[0]?.CaseWhen?.result, scope, schema);
    if (kind === 'CaseWhen') return inferType(node.result, scope, schema);
    if (kind === 'MinMaxExpr') return inferType(node.args?.[0], scope, schema);
    if (kind === 'CoalesceExpr' || kind === 'NullIfExpr') return inferType(node.args?.[0], scope, schema);
    return { type: 'string' };
  }

  function containsAggregate(value: unknown): boolean {
    const current = oneNode(value);
    if (current?.[0] === 'FuncCall' && ['avg', 'count', 'max', 'min', 'sum', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'corr'].includes(functionName(current[1]))) return true;
    if (!record(value)) return Array.isArray(value) ? value.some(containsAggregate) : false;
    return Object.values(current ? current[1] : value).some(containsAggregate);
  }

  function aggregatesUnitDependentMeasure(value: unknown, scope: Scope): boolean {
    const origins = expressionOrigins(value, scope);
    const quantity = origins.has('report_assistant.reports.actual_quantity');
    if (!quantity) return false;
    const inspect = (item: unknown): boolean => {
      const current = oneNode(item);
      if (current?.[0] === 'FuncCall' && ['avg', 'max', 'min', 'sum', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'corr'].includes(functionName(current[1]))) return true;
      if (Array.isArray(item)) return item.some(inspect);
      if (!record(item)) return false;
      return Object.values(current ? current[1] : item).some(inspect);
    };
    return inspect(value);
  }

  function hasUnitGrouping(value: unknown, scope: Scope): boolean {
    return expressionOrigins(value, scope).has('report_assistant.reports.unit');
  }

  function hasSingleUnitFilter(value: unknown, scope: Scope): boolean {
    const current = oneNode(value);
    if (current?.[0] === 'BoolExpr') {
      if (current[1].boolop !== 'AND_EXPR') return false;
      return (current[1].args ?? []).some((item: unknown) => hasSingleUnitFilter(item, scope));
    }
    if (current?.[0] !== 'A_Expr' || operatorName(current[1]) !== '=') return false;
    const isParameter = (item: unknown) => {
      let node = oneNode(item);
      while (node?.[0] === 'TypeCast') node = oneNode(node[1].arg);
      return node?.[0] === 'ParamRef';
    };
    const left = simpleOrigin(current[1].lexpr, scope);
    const right = simpleOrigin(current[1].rexpr, scope);
    return left === 'report_assistant.reports.unit' && isParameter(current[1].rexpr) ||
      right === 'report_assistant.reports.unit' && isParameter(current[1].lexpr);
  }

  function joinEqualityPairs(value: unknown, scope: Scope, leftScope: Scope, rightScope: Scope): Array<[string, string]> | undefined {
    const current = oneNode(value);
    if (current?.[0] === 'BoolExpr') {
      if (current[1].boolop !== 'AND_EXPR') return undefined;
      const pairs: Array<Array<[string, string]> | undefined> = (current[1].args ?? []).map((item: unknown) => joinEqualityPairs(item, scope, leftScope, rightScope));
      return pairs.some((entry) => !entry) ? undefined : pairs.flatMap((entry) => entry ?? []);
    }
    if (current?.[0] !== 'A_Expr' || operatorName(current[1]) !== '=') return undefined;
    const first = directReference(current[1].lexpr, scope);
    const second = directReference(current[1].rexpr, scope);
    if (!first || !second) return undefined;
    const leftSources = [...leftScope.aliases.values()];
    const rightSources = [...rightScope.aliases.values()];
    const forward = leftSources.includes(first.source) && rightSources.includes(second.source);
    const reverse = leftSources.includes(second.source) && rightSources.includes(first.source);
    if (!forward && !reverse) return undefined;
    const l = forward ? first : second;
    const r = forward ? second : first;
    const left = l.source.directColumns?.get(l.column);
    const right = r.source.directColumns?.get(r.column);
    return left && right ? [[left, right]] : undefined;
  }
  function assertJoinCardinality(
    leftOrigin: string,
    rightOrigin: string,
    joinType: string,
    left: Source,
    right: Source,
  ) {
    const relationship = verifiedJoins.get(pair(leftOrigin, rightOrigin));

    if (!relationship) {
      fail('SQL_JOIN_RELATIONSHIP_NOT_VERIFIED', 'quals', 'JoinExpr');
    }

    if (joinType !== 'JOIN_INNER' && joinType !== 'JOIN_LEFT') fail('SQL_JOIN_CARDINALITY_NOT_SAFE', 'jointype', 'JoinExpr');
    if (relationship.cardinality === 'one-to-one') {
      return;
    }

    const firstRelation = leftOrigin.slice(0, leftOrigin.lastIndexOf('.'));
    const secondRelation = rightOrigin.slice(0, rightOrigin.lastIndexOf('.'));

    const validRelationship =
      (firstRelation === relationship.many && secondRelation === relationship.one) ||
      (firstRelation === relationship.one && secondRelation === relationship.many);

    const validDirection = left.relations?.has(relationship.many) && right.relations?.has(relationship.one);
    const validJoinType = joinType === 'JOIN_INNER' || joinType === 'JOIN_LEFT';

    if (!validRelationship || !validDirection || !validJoinType) {
      fail('SQL_JOIN_CARDINALITY_NOT_SAFE', 'jointype', 'JoinExpr');
    }
  }
  function directReference(value: unknown, scope: Scope): { source: Source; column: string } | undefined {
    const current = oneNode(value);
    if (current?.[0] !== 'ColumnRef') return undefined;
    const fields = (current[1].fields ?? []).map(str);
    if (fields.some((field: unknown) => !field) || fields.length < 1 || fields.length > 3) return undefined;
    const column = fields.at(-1)!;
    const candidates = fields.length === 1 ? [...scope.aliases.values()].filter((source) => source.columns.has(column))
      : [scope.aliases.get(fields.at(-2)!)].filter((source): source is Source => Boolean(source?.columns.has(column)));
    if (candidates.length !== 1) return undefined;
    resolveColumn(current[1], scope, new Set());
    return { source: candidates[0]!, column };
  }
  function simpleOrigin(value: unknown, scope: Scope): string | undefined {
    let current = oneNode(value);
    while (current?.[0] === 'TypeCast') current = oneNode(current[1].arg);
    if (current?.[0] !== 'ColumnRef') return undefined;
      const origins = resolveColumn(current[1], scope, new Set());
    return origins.size === 1 ? [...origins][0] : undefined;
  }
  function validateLimit(value: unknown, values: SqlParameter[], references: Set<number>, max: number, path: string, allowZero = false) {
    const current = oneNode(value);
    if (current?.[0] === 'TypeCast') {
      validateCast(current[1]);
      if (!['int2', 'int4', 'int8', 'integer', 'smallint', 'bigint'].includes(typeName(current[1].typeName)) || oneNode(current[1].arg)?.[0] !== 'ParamRef') fail('SQL_RESULT_LIMIT_INVALID', path);
      return validateLimit(current[1].arg, values, references, max, path, allowZero);
    }
    if (current?.[0] === 'ParamRef') {
      const index = Number(current[1].number);
      const rawValue = values[index - 1];
      const parsedValue = typeof rawValue === 'string' && /^\d+$/.test(rawValue) ? Number(rawValue) : NaN;
      if (!Number.isInteger(index) || index < 1 || index > values.length || !Number.isInteger(parsedValue) || parsedValue < (allowZero ? 0 : 1) || parsedValue > max) fail('SQL_RESULT_LIMIT_INVALID', path);
      references.add(index);
      return parsedValue;
    }
    if (current?.[0] === 'A_Const') {
      const raw = current[1].ival?.ival ?? current[1].fval?.fval;
      if (!Number.isInteger(Number(raw)) || Number(raw) < (allowZero ? 0 : 1) || Number(raw) > max) fail('SQL_RESULT_LIMIT_INVALID', path);
      return Number(raw);
    }
    fail('SQL_RESULT_LIMIT_INVALID', path);
  }
  function validateFunction(node: Node) {
    const name = functionName(node);
    const parts = (node.funcname ?? []).map(str).filter(Boolean) as string[];
    if (!READ_ONLY_FUNCTIONS.has(name) || parts.length > 2 || (parts.length === 2 && parts[0] !== 'pg_catalog')) fail('SQL_FUNCTION_NOT_ALLOWED');
    if ((node.agg_star || node.agg_distinct) && !['count', 'sum', 'avg', 'min', 'max'].includes(name)) fail('SQL_AGGREGATE_FORM_NOT_ALLOWED');
    if (node.agg_star && name !== 'count') fail('SQL_AGGREGATE_FORM_NOT_ALLOWED');
  }
  function validateOperator(node: Node) {
    const name = operatorName(node);
    const parts = (node.name ?? []).map(str).filter(Boolean);
    const allowedKinds = new Set(['AEXPR_OP', 'AEXPR_IN', 'AEXPR_LIKE', 'AEXPR_ILIKE', 'AEXPR_BETWEEN', 'AEXPR_NOT_BETWEEN', 'AEXPR_NULLIF']);
    if (!allowedKinds.has(String(node.kind)) || parts.length !== 1 || !OPERATORS.has(name)) fail('SQL_OPERATOR_NOT_ALLOWED');
  }
  function validateCast(node: Node) {
    const type = typeName(node.typeName);
    if (!TYPES.has(type)) fail('SQL_CAST_NOT_ALLOWED');
  }
  function functionName(node: Node) {
    return (node.funcname ?? []).map(str).filter(Boolean).at(-1)?.toLowerCase() ?? '';
  }
  function operatorName(node: Node) { return (node.name ?? []).map(str).filter(Boolean).at(-1)?.toUpperCase() ?? ''; }
  function typeName(value: unknown) {
    const pair = oneNode(value);
    const type = pair?.[0] === 'TypeName' ? pair[1] : record(value) ? value : undefined;
    if (!type) return '';
    const names = (type.names ?? []).map(str).filter(Boolean) as string[];
    if (type.arrayBounds?.length || type.typmods?.length || type.setof || type.pct_type || names.length < 1 || names.length > 2) return '';
    if (names.length === 2 && names[0] !== 'pg_catalog') return '';
    return names.at(-1)!.toLowerCase();
  }
  function queryOutputNames(select: Node): string[] {
    if (!Array.isArray(select.targetList)) return [];
    return select.targetList.map((item: unknown) => {
      const target = oneNode(item);
      return target?.[0] === 'ResTarget' && typeof target[1].name === 'string' ? target[1].name : '';
    });
  }
}

export async function describeAtomicSqlStructure(sql: string): Promise<SqlStructureSummary | { parseFailed: true; sqlLength: number }> {
  let parsed: any;
  try { parsed = await parse(sql); } catch { return { parseFailed: true, sqlLength: sql.length }; }
  const relations = new Set<string>();
  const columns = new Set<string>();
  const functions = new Set<string>();
  const operators = new Set<string>();
  const casts = new Set<string>();
  const cteNames = new Set<string>();
  let unapprovedRelationCount = 0, cteCount = 0, joinCount = 0, parameterCount = 0, literalCount = 0, wildcardCount = 0;
  const collectCtes = (value: unknown, depth = 0) => {
    if (depth > MAX_AST_DEPTH || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((item) => collectCtes(item, depth + 1)); return; }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'CommonTableExpr' && record(child) && typeof child.ctename === 'string') cteNames.add(child.ctename.toLowerCase());
      collectCtes(child, depth + 1);
    }
  };
  collectCtes(parsed.stmts);
  const visit = (value: unknown, depth = 0) => {
    if (depth > MAX_AST_DEPTH || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1)); return; }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'RangeVar' && record(child)) {
        const relation = `${child.schemaname ?? ''}.${child.relname ?? ''}`;
        if (ALLOWED_RELATIONS.has(relation)) relations.add(relation);
        else if (!child.schemaname && cteNames.has(String(child.relname ?? '').toLowerCase())) { /* CTE reference, not a physical relation. */ }
        else unapprovedRelationCount++;
      } else if (key === 'FuncCall' && record(child)) {
        const name = (child.funcname ?? []).map(str).filter(Boolean).at(-1)?.toLowerCase();
        functions.add(name && READ_ONLY_FUNCTIONS.has(name) ? name : 'other');
      } else if (key === 'CommonTableExpr') cteCount++;
      else if (key === 'JoinExpr') joinCount++;
      else if (key === 'ParamRef') parameterCount++;
      else if (key === 'A_Const') literalCount++;
      else if (key === 'A_Star') wildcardCount++;
      else if (key === 'A_Expr' && record(child)) {
        const operator = (child.name ?? []).map(str).filter(Boolean).at(-1)?.toUpperCase();
        if (operator && OPERATORS.has(operator)) operators.add(operator);
        else if (operator) operators.add('other');
      } else if (key === 'TypeCast' && record(child)) {
        const type = (child.typeName?.names ?? []).map(str).filter(Boolean).at(-1)?.toLowerCase();
        if (type && TYPES.has(type)) casts.add(type);
        else if (type) casts.add('other');
      }
      else if (key === 'ColumnRef' && record(child)) {
        const fields = Array.isArray(child.fields) ? child.fields.map(str).filter((name): name is string => Boolean(name)) : [];
        const name = fields.at(-1);
        if (name && ATOMIC_SQL_RELATIONS.some((relation) => name in ATOMIC_SQL_SCHEMA[relation]!.columns)) columns.add(name);
      }
      visit(child, depth + 1);
    }
  };
  visit(parsed.stmts);
  return {
    statementCount: Array.isArray(parsed.stmts) ? parsed.stmts.length : 0,
    statementTypes: [...new Set<string>((parsed.stmts ?? []).map((entry: any): string => {
      const kind = oneNode(entry?.stmt)?.[0];
      return kind && /^[A-Z][A-Za-z0-9_]*$/.test(kind) ? kind : 'other';
    }))],
    relations: [...relations].sort(), columns: [...columns].sort(), unapprovedRelationCount, cteCount, joinCount,
    functions: [...functions].sort(), operators: [...operators].sort(), casts: [...casts].sort(), parameterCount, literalCount, wildcardCount,
  };
}

function resolveColumn(node: Node, scope: Scope, outputAliases: Set<string>): Set<string> {
  const fields = Array.isArray(node.fields) ? node.fields.map((field: unknown) => str(field)) : [];
  if (node.fields?.some((field: unknown) => oneNode(field)?.[0] === 'A_Star')) fail('SQL_LITERAL_OR_STAR_NOT_ALLOWED');
  if (!fields.length || fields.some((item: unknown) => !item)) fail('SQL_COLUMN_REFERENCE_INVALID');
  const names = fields as string[];
  if (names.length === 1 && outputAliases.has(names[0]!)) {
    const projected = scope.outputOrigins?.get(names[0]!);
    const physical = [...scope.aliases.values()].flatMap((source) => [...(source.columns.get(names[0]!) ?? [])]);
    return new Set([...(projected ?? []), ...physical]);
  }
  if (names.length === 1) {
    const found = [...scope.aliases.values()].filter((source) => source.columns.has(names[0]!));
    if (found.length > 1 && !scope.usingColumns.has(names[0]!)) fail('SQL_COLUMN_AMBIGUOUS', safePath(names[0]!));
    if (!found.length) fail('SQL_COLUMN_NOT_AUTHORIZED', safePath(names[0]!));
    const origins = unionOrigins(found.map((source) => source.columns.get(names[0]!) ?? new Set()));
    return origins;
  }
  if (names.length === 2) {
    const source = scope.aliases.get(names[0]!);
    const origins = source?.columns.get(names[1]!);
    if (!origins) fail('SQL_COLUMN_NOT_AUTHORIZED', safePath(`${names[0]}.${names[1]}`));
    return new Set(origins);
  }
  if (names.length === 3) {
    const source = scope.aliases.get(names[1]!);
    const origins = source?.columns.get(names[2]!);
    if (!origins || [...origins].some((origin) => !origin.startsWith(`${names[0]}.`))) fail('SQL_COLUMN_NOT_AUTHORIZED', safePath(names.join('.')));
    return new Set(origins);
  }
  fail('SQL_COLUMN_REFERENCE_INVALID');
}

function combineColumns(left: Source, right: Source, usingColumns: Set<string>) {
  const columns = new Map(left.columns);
  for (const [name, origins] of right.columns) {
    if (!columns.has(name)) columns.set(name, origins);
    else if (usingColumns.has(name)) columns.set(name, unionOrigins([columns.get(name)!, origins]));
  }
  const classifications = new Map<string, 'INTERNAL' | 'AGGREGATE'>();
  for (const name of columns.keys()) classifications.set(name,
    left.classifications?.get(name) === 'AGGREGATE' || right.classifications?.get(name) === 'AGGREGATE' ? 'AGGREGATE' : 'INTERNAL');
  return { columns, classifications, relations: new Set([...(left.relations ?? []), ...(right.relations ?? [])]) };
}
function unionOrigins(sets: Iterable<Set<string>>) { return new Set([...sets].flatMap((set) => [...set])); }
