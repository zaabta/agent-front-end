import { z } from 'zod';
import { METRIC_AGGREGATIONS } from './semantic.constants.js';

export type MetricAggregation = { measure: string; operation: typeof METRIC_AGGREGATIONS[number] };
export type MetricExpression =
  | MetricAggregation
  | { constant: '100' }
  | { operator: '+' | '-' | '*' | '/'; left: MetricExpression; right: MetricExpression };
export type MetricGrain = {
  measure: string;
  stages: Array<{ operation: typeof METRIC_AGGREGATIONS[number]; dimensions: string[] }>;
};
export type MetricPeriod = { id: string; column: string; start: string; endExclusive: string; role: 'baseline' | 'target' | 'other' };
export type MetricFilter =
  | { column: string; operator: '=' | '<>' | '>' | '>=' | '<' | '<='; value: string }
  | { column: string; operator: 'in'; values: string[] }
  | { column: string; operator: 'between'; lower: string; upper: string };
export type AtomicSqlOutput = { name: string; type: 'number' | 'integer' | 'string' | 'boolean' | 'date'; nullable: boolean };
export type AtomicSqlSemanticContract = {
  intentEvidence: 'model_proposed';
  measures: string[];
  operations: Array<
    | { kind: 'aggregate'; measure: string; operation: typeof METRIC_AGGREGATIONS[number]; stages: MetricGrain['stages'] }
    | { kind: 'count'; output: string; distinctMeasure: string | null }
    | { kind: 'expression'; output: string; expression: MetricExpression }
    | { kind: 'comparison'; output: string; measure: string; operation: typeof METRIC_AGGREGATIONS[number]; baselinePeriodId: string; baselineOutput: string; targetPeriodId: string; targetOutput: string; calculation: 'absolute_difference' | 'percentage_change' }
    | { kind: 'window'; output: string; function: 'lag' | 'lead' | 'rank' | 'dense_rank' | 'row_number' | 'sum' | 'avg' | 'count'; operand: string | null; partitionBy: string[]; orderBy: Array<{ dimension: string; direction: 'asc' | 'desc' }>; frame: 'default' | 'running' | 'whole_partition'; adjacency: 'none' | 'calendar_period' }
    | { kind: 'ranking'; measureOutput: string; rankOutput: string; direction: 'asc' | 'desc'; count: number }
  >;
  dimensions: Array<{ source: string; output: string; bucket: 'none' | 'day' | 'month' | 'quarter' | 'year' }>;
  filters: MetricFilter[];
  periods: MetricPeriod[];
  ordering: Array<{ output: string; direction: 'asc' | 'desc' }>;
  result: {
    cardinality: 'scalar' | 'top_n' | 'grouped' | 'rows';
    groupKeys: string[];
    requiredOutputs: AtomicSqlOutput[];
    emptyRows: 'valid' | 'invalid';
    periodOutputs: Array<{ periodId: string; output: string }>;
    limit: { rows: number; intent: 'scalar' | 'top_n' | 'bounded' };
  };
};

const leafExpression = z.union([
  z.object({ measure: z.string().min(1), operation: z.enum(METRIC_AGGREGATIONS) }).strict(),
  z.object({ constant: z.literal('100') }).strict(),
]);
function expressionSchema(depth: number): z.ZodType<MetricExpression> {
  if (!depth) return leafExpression;
  const child = expressionSchema(depth - 1);
  return z.union([leafExpression, z.object({
    operator: z.enum(['+', '-', '*', '/']), left: child, right: child,
  }).strict()]);
}

const grainStageSchema = z.object({ operation: z.enum(METRIC_AGGREGATIONS), dimensions: z.array(z.string().min(1)).max(16) }).strict();
const outputSchema = z.object({ name: z.string().min(1).max(64), type: z.enum(['number', 'integer', 'string', 'boolean', 'date']), nullable: z.boolean() }).strict();
const filterSchema = z.union([
  z.object({ column: z.string().min(1), operator: z.enum(['=', '<>', '>', '>=', '<', '<=']), value: z.string().max(250) }).strict(),
  z.object({ column: z.string().min(1), operator: z.literal('in'), values: z.array(z.string().max(250)).min(1).max(32) }).strict(),
  z.object({ column: z.string().min(1), operator: z.literal('between'), lower: z.string().max(250), upper: z.string().max(250) }).strict(),
]);
export const atomicSqlSemanticContractSchema: z.ZodType<AtomicSqlSemanticContract> = z.object({
  intentEvidence: z.literal('model_proposed'),
  measures: z.array(z.string().min(1)).max(32),
  operations: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('aggregate'), measure: z.string().min(1), operation: z.enum(METRIC_AGGREGATIONS), stages: z.array(grainStageSchema).max(3) }).strict(),
    z.object({ kind: z.literal('count'), output: z.string().min(1).max(64), distinctMeasure: z.string().min(1).nullable() }).strict(),
    z.object({ kind: z.literal('expression'), output: z.string().min(1).max(64), expression: expressionSchema(3) }).strict(),
    z.object({ kind: z.literal('comparison'), output: z.string().min(1).max(64), measure: z.string().min(1), operation: z.enum(METRIC_AGGREGATIONS), baselinePeriodId: z.string().min(1), baselineOutput: z.string().min(1).max(64), targetPeriodId: z.string().min(1), targetOutput: z.string().min(1).max(64), calculation: z.enum(['absolute_difference', 'percentage_change']) }).strict(),
    z.object({ kind: z.literal('window'), output: z.string().min(1).max(64), function: z.enum(['lag', 'lead', 'rank', 'dense_rank', 'row_number', 'sum', 'avg', 'count']), operand: z.string().nullable(), partitionBy: z.array(z.string()), orderBy: z.array(z.object({ dimension: z.string(), direction: z.enum(['asc', 'desc']) }).strict()), frame: z.enum(['default', 'running', 'whole_partition']), adjacency: z.enum(['none', 'calendar_period']) }).strict(),
    z.object({ kind: z.literal('ranking'), measureOutput: z.string().min(1).max(64), rankOutput: z.string().min(1).max(64), direction: z.enum(['asc', 'desc']), count: z.number().int().min(1).max(100) }).strict(),
  ])).max(32),
  dimensions: z.array(z.object({ source: z.string().min(1), output: z.string().min(1).max(64), bucket: z.enum(['none', 'day', 'month', 'quarter', 'year']) }).strict()).max(16),
  filters: z.array(filterSchema).max(32),
  periods: z.array(z.object({ id: z.string().min(1).max(64), column: z.string().min(1), start: z.string(), endExclusive: z.string(), role: z.enum(['baseline', 'target', 'other']) }).strict()).max(16),
  ordering: z.array(z.object({ output: z.string().min(1).max(64), direction: z.enum(['asc', 'desc']) }).strict()).max(16),
  result: z.object({
    cardinality: z.enum(['scalar', 'top_n', 'grouped', 'rows']),
    groupKeys: z.array(z.string().min(1).max(64)).max(16),
    requiredOutputs: z.array(outputSchema).min(1).max(32),
    emptyRows: z.enum(['valid', 'invalid']),
    periodOutputs: z.array(z.object({ periodId: z.string().min(1), output: z.string().min(1).max(64) }).strict()).max(16),
    limit: z.object({ rows: z.number().int().min(1).max(100), intent: z.enum(['scalar', 'top_n', 'bounded']) }).strict(),
  }).strict(),
}).strict().superRefine((contract, context) => {
  const periodIds = contract.periods.map(({ id }) => id);
  if (new Set(periodIds).size !== periodIds.length) context.addIssue({ code: 'custom', path: ['periods'], message: 'Period IDs must be unique.' });
  const outputNames = contract.result.requiredOutputs.map(({ name }) => name);
  if (new Set(outputNames).size !== outputNames.length) context.addIssue({ code: 'custom', path: ['result', 'requiredOutputs'], message: 'Output names must be unique.' });
  if (contract.result.groupKeys.some((key) => !outputNames.includes(key))) context.addIssue({ code: 'custom', path: ['result', 'groupKeys'], message: 'Group keys must be required outputs.' });
  if (contract.dimensions.some(({ output }) => !outputNames.includes(output)) ||
      contract.ordering.some(({ output }) => !outputNames.includes(output)))
    context.addIssue({ code: 'custom', path: ['dimensions'], message: 'Dimensions and ordering must refer to required outputs.' });
  for (const operation of contract.operations) {
    const outputs = operation.kind === 'ranking' ? [operation.measureOutput, operation.rankOutput]
      : operation.kind === 'aggregate' ? [] : [operation.output];
    if (outputs.some((output) => !outputNames.includes(output))) context.addIssue({ code: 'custom', path: ['operations'], message: 'Operation outputs must be required outputs.' });
  }
  if (contract.result.cardinality === 'scalar' && contract.result.groupKeys.length) context.addIssue({ code: 'custom', path: ['result', 'groupKeys'], message: 'Scalar results cannot have group keys.' });
  if (contract.result.cardinality === 'top_n' && contract.result.limit.intent !== 'top_n') context.addIssue({ code: 'custom', path: ['result', 'limit'], message: 'Top-N results require a top-N limit intent.' });
  if (contract.result.cardinality === 'top_n' && !contract.operations.some((operation) => operation.kind === 'ranking')) context.addIssue({ code: 'custom', path: ['operations'], message: 'Top-N results require a ranking operation.' });
  if (contract.result.limit.intent === 'top_n' && contract.result.cardinality !== 'top_n') context.addIssue({ code: 'custom', path: ['result', 'limit'], message: 'Top-N limit intent requires top-N cardinality.' });
  if (contract.result.limit.intent === 'scalar' && contract.result.cardinality !== 'scalar') context.addIssue({ code: 'custom', path: ['result', 'limit'], message: 'Scalar limit intent requires scalar cardinality.' });
  if (contract.result.cardinality === 'top_n') {
    const ranking = contract.operations.find((operation) => operation.kind === 'ranking');
    const window = ranking && contract.operations.find((operation): operation is Extract<AtomicSqlSemanticContract['operations'][number], { kind: 'window' }> =>
      operation.kind === 'window' && operation.output === ranking.rankOutput);
    if (!ranking || !contract.result.groupKeys.length || ranking.count !== contract.result.limit.rows ||
        !window || !['rank', 'dense_rank'].includes(window.function) || window.operand !== null ||
        window.orderBy[0]?.dimension !== ranking.measureOutput || window.orderBy[0]?.direction !== ranking.direction ||
        contract.ordering.length !== contract.result.groupKeys.length + 1 ||
        contract.ordering[0]?.output !== ranking.rankOutput || contract.ordering[0]?.direction !== 'asc' ||
        contract.result.groupKeys.some((key) => !contract.ordering.slice(1).some(({ output }) => output === key)))
      context.addIssue({ code: 'custom', path: ['result'], message: 'Top-N result limit, ranking output and ordering must agree.' });
  }
  for (const mapping of contract.result.periodOutputs) if (!periodIds.includes(mapping.periodId) || !outputNames.includes(mapping.output))
    context.addIssue({ code: 'custom', path: ['result', 'periodOutputs'], message: 'Period outputs must refer to declared periods and outputs.' });
  if (new Set(contract.result.periodOutputs.map(({ periodId, output }) => `${periodId}:${output}`)).size !== contract.result.periodOutputs.length)
    context.addIssue({ code: 'custom', path: ['result', 'periodOutputs'], message: 'Period output mappings must be unique.' });
  if (new Set(contract.result.periodOutputs.map(({ output }) => output)).size !== contract.result.periodOutputs.length)
    context.addIssue({ code: 'custom', path: ['result', 'periodOutputs'], message: 'Each output must map to one period.' });
  for (const operation of contract.operations) {
    if ((operation.kind === 'aggregate' || operation.kind === 'comparison') && !contract.measures.includes(operation.measure))
      context.addIssue({ code: 'custom', path: ['operations'], message: 'Operation measures must be declared in contract.measures.' });
    if (operation.kind === 'comparison' && (!periodIds.includes(operation.baselinePeriodId) || !periodIds.includes(operation.targetPeriodId)))
      context.addIssue({ code: 'custom', path: ['operations'], message: 'Comparisons must refer to declared periods.' });
    if (operation.kind === 'comparison' && (!contract.result.periodOutputs.some(({ periodId, output }) => periodId === operation.baselinePeriodId && output === operation.baselineOutput) ||
      !contract.result.periodOutputs.some(({ periodId, output }) => periodId === operation.targetPeriodId && output === operation.targetOutput)))
      context.addIssue({ code: 'custom', path: ['operations'], message: 'Comparison outputs must map to their declared periods.' });
    if (operation.kind === 'comparison' && (contract.periods.find(({ id }) => id === operation.baselinePeriodId)?.role !== 'baseline' ||
      contract.periods.find(({ id }) => id === operation.targetPeriodId)?.role !== 'target'))
      context.addIssue({ code: 'custom', path: ['operations'], message: 'Comparison period roles must match baseline and target.' });
  }
});

export function contractMeasureRequirements(contract: AtomicSqlSemanticContract) {
  const measures = new Set(contract.measures);
  const addExpression = (value: MetricExpression): void => {
    if ('measure' in value) measures.add(value.measure);
    else if ('operator' in value) { addExpression(value.left); addExpression(value.right); }
  };
  for (const operation of contract.operations) {
    if (operation.kind === 'expression') addExpression(operation.expression);
  }
  return [...measures];
}
