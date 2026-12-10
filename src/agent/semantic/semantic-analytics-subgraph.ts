import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { SemanticAnalyticsService, SemanticCatalog } from './semantic-analytics.service.js';
import { semanticAnalyticalIntentSchema } from './semantic.schema.js';
import type { SemanticCubeQuery } from './semantic.schema.js';
import type { SemanticAnalyticalIntent, SemanticCalculation, SemanticEvidenceAssessment, SemanticExplanation, SemanticQueryResult } from './semantic.types.js';
import { calculateSemanticValue, rankSemanticRows } from './semantic-calculations.js';
import { semanticQueryShape } from './semantic-analytics.service.js';

type Query = SemanticCubeQuery;
type PeriodResult = { id: string; start: string; end: string; result: any };
type SubgraphState = {
  operation: 'discover' | 'query' | 'explain';
  domain?: string;
  member?: string;
  query?: Query;
  intent?: unknown;
  catalog?: SemanticCatalog;
  resolvedIntent?: SemanticAnalyticalIntent;
  validationError?: { code: string; fieldPath?: string; message: string };
  periods?: PeriodResult[];
  result?: unknown;
};

const State = Annotation.Root({
  operation: Annotation<SubgraphState['operation']>,
  domain: Annotation<string | undefined>,
  member: Annotation<string | undefined>,
  query: Annotation<Query | undefined>,
  intent: Annotation<unknown>,
  catalog: Annotation<SemanticCatalog | undefined>,
  resolvedIntent: Annotation<SemanticAnalyticalIntent | undefined>,
  validationError: Annotation<SubgraphState['validationError']>,
  periods: Annotation<PeriodResult[] | undefined>,
  result: Annotation<unknown>,
});

const membersOf = (query: Query) => [
  ...(query.measures ?? []), ...(query.dimensions ?? []), ...(query.segments ?? []),
  ...(query.timeDimensions ?? []).map((item: any) => item.dimension),
  ...(query.filters ?? []).map((item: any) => item.member), ...Object.keys(query.order ?? {}),
];

function memberFrom(catalog: SemanticCatalog, name: string) {
  return catalog.domains.flatMap((domain) => [...(domain.measures ?? []), ...(domain.dimensions ?? []), ...(domain.segments ?? [])])
    .find((member) => member.name === name);
}

function inferredIntent(query: Query): SemanticAnalyticalIntent {
  const comparisons = (query.timeDimensions ?? []).flatMap((item: any) =>
    (item.compareDateRange ?? []).map((range: string[], index: number) => ({ id: `period-${index + 1}`, start: range[0]!, end: range[1]! })));
  const operations: SemanticAnalyticalIntent['operations'] = comparisons.length ? ['comparison']
    : query.order && query.limit ? ['ranking']
      : (query.dimensions?.length ?? 0) ? ['grouped_aggregation']
        : ['aggregate'];
  const dimensions = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map((item: any) => item.dimension)];
  const granularity = query.timeDimensions?.find((item) => item.granularity)?.granularity;
  const firstOrder = Object.entries(query.order ?? {})[0];
  return {
    ...(membersOf(query).length ? { domain: membersOf(query)[0]!.split('.')[0] } : {}),
    operations,
    measures: query.measures ?? [],
    dimensions,
    filters: query.filters ?? [],
    dateRanges: comparisons,
    ...(granularity ? { granularity } : {}),
    grouping: query.dimensions ?? [],
    ...(firstOrder ? {
      sorting: { member: firstOrder[0], direction: firstOrder[1] },
    } : {}),
    ...(query.limit ? { resultLimit: query.limit } : {}),
    ...(comparisons.length >= 2 ? { comparison: { baseline: comparisons[0]!.id, target: comparisons[1]!.id } } : {}),
    calculations: [],
    requiredEvidence: [...new Set([...(query.measures ?? []), ...dimensions])],
  };
}

function validateIntent(intent: SemanticAnalyticalIntent, query: Query, catalog: SemanticCatalog) {
  const queryMeasures = new Set<string>(query.measures ?? []);
  const queryDimensions = new Set<string>([
    ...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map((item: any) => item.dimension),
  ]);
  const requestedMembers = new Set([...queryMeasures, ...queryDimensions]);
  if (intent.measures.length !== queryMeasures.size || intent.measures.some((member) => !queryMeasures.has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.measures', message: 'The requested measures do not match the Cube query.' };
  if (intent.dimensions.length !== queryDimensions.size || intent.dimensions.some((member) => !queryDimensions.has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dimensions', message: 'The requested dimensions do not match the Cube query.' };
  if (intent.requiredEvidence.some((member) => !requestedMembers.has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.requiredEvidence', message: 'Required evidence is not selected by the Cube query.' };
  if (intent.filters.some((filter) => !(query.filters ?? []).some((candidate: any) =>
    candidate.member === filter.member && candidate.operator === filter.operator && JSON.stringify(candidate.values) === JSON.stringify(filter.values))))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.filters', message: 'A requested filter is not present in the Cube query.' };
  if (intent.filters.length !== (query.filters ?? []).length)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.filters', message: 'The intent and Cube query filters do not match.' };
  if (intent.measures.some((member) => !queryMeasures.has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.measures', message: 'The intent measure is not selected by the Cube query.' };
  if (intent.dimensions.some((member) => !queryDimensions.has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dimensions', message: 'The intent dimension is not selected by the Cube query.' };
  if (intent.grouping.some((member) => !new Set(query.dimensions ?? []).has(member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.grouping', message: 'The requested grouping is not present in the Cube query.' };
  if (intent.sorting && (query.order?.[intent.sorting.member] !== intent.sorting.direction ||
    Object.keys(query.order ?? {}).some((member) => member !== intent.sorting!.member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.sorting', message: 'The requested sort is not present in the Cube query.' };
  if (intent.resultLimit !== undefined && query.limit !== intent.resultLimit)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.resultLimit', message: 'The requested result limit does not match the Cube query.' };
  const operations = new Set(intent.operations);
  if (operations.has('ranking') && (!intent.sorting || !intent.resultLimit))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.operations', message: 'Ranking requires an explicit sort and result limit.' };
  if (operations.has('comparison') && intent.dateRanges.length < 2)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dateRanges', message: 'Comparison requires at least two identified periods.' };
  if (operations.has('trend') && !(query.timeDimensions ?? []).some((item: any) => item.granularity))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.granularity', message: 'Trend analysis requires a time granularity.' };
  if (operations.has('distribution') && !queryDimensions.size)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dimensions', message: 'Distribution requires a selected dimension.' };
  if (operations.has('grouped_aggregation') && !query.dimensions?.length)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.grouping', message: 'Grouped aggregation requires a selected grouping.' };
  if ((operations.has('multi_step') || operations.has('difference') || operations.has('percentage_change')) && !intent.calculations.length && !operations.has('comparison'))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.calculations', message: 'Multi-step calculations require explicit operands.' };
  const timeRanges = (query.timeDimensions ?? []).flatMap((item: any) => item.compareDateRange ?? []);
  if (intent.dateRanges.length && timeRanges.length && intent.dateRanges.some((period) =>
    !timeRanges.some((range: string[]) => range[0] === period.start && range[1] === period.end)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dateRanges', message: 'A requested period is not present in the Cube query.' };
  const requestedRangeKeys = intent.dateRanges.map(({ start, end }) => `${start}->${end}`);
  const actualRangeKeys = timeRanges.map((range: string[]) => `${range[0]}->${range[1]}`);
  if (operations.has('comparison') && (timeRanges.length !== intent.dateRanges.length ||
    new Set(requestedRangeKeys).size !== requestedRangeKeys.length ||
    requestedRangeKeys.some((key) => !actualRangeKeys.includes(key))))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dateRanges', message: 'Comparison periods must match the requested Cube ranges.' };
  const ordinaryRanges = (query.timeDimensions ?? []).map((item: any) => item.dateRange)
    .filter((range: unknown) => Array.isArray(range) && range.length === 2);
  if (!operations.has('comparison') && intent.dateRanges.length &&
    intent.dateRanges.some(({ start, end }) => !ordinaryRanges.some((range: string[]) => range[0] === start && range[1] === end)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.dateRanges', message: 'A requested date range is not present in the Cube query.' };
  if (operations.has('ranking') && (!intent.sorting || !intent.measures.includes(intent.sorting.member)))
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.sorting', message: 'Ranking must sort a selected measure.' };
  if (operations.has('ranking') && !query.dimensions?.length)
    return { code: 'SEMANTIC_INTENT_QUERY_MISMATCH', fieldPath: 'intent.grouping', message: 'Ranking requires a grouped result.' };
  if (new Set(intent.dateRanges.map(({ id }) => id)).size !== intent.dateRanges.length)
    return { code: 'SEMANTIC_INTENT_INVALID', fieldPath: 'intent.dateRanges', message: 'Comparison period identifiers must be unique.' };
  if (intent.domain && membersOf(query).some((member) => member.split('.')[0] !== intent.domain))
    return { code: 'SEMANTIC_CROSS_DOMAIN_JOIN_UNVERIFIED', fieldPath: 'intent.domain', message: 'The query contains members outside the selected semantic domain.' };
  const units = new Map<string, unknown>(intent.measures.map((member) => [member, memberFrom(catalog, member)?.meta?.unit]));
  for (const calculation of intent.calculations) {
    const left = memberFrom(catalog, calculation.left);
    const right = memberFrom(catalog, calculation.right);
    const leftUnit = units.get(calculation.left) ?? left?.meta?.unit;
    const rightUnit = units.get(calculation.right) ?? right?.meta?.unit;
    if ((!intent.measures.includes(calculation.left) && !units.has(calculation.left)) ||
      (!intent.measures.includes(calculation.right) && !units.has(calculation.right)))
      return { code: 'SEMANTIC_CALCULATION_OPERAND_UNAVAILABLE', fieldPath: 'intent.calculations', message: 'Calculation operands must be selected available measures.' };
    if (typeof leftUnit !== 'string' || typeof rightUnit !== 'string' || leftUnit !== rightUnit)
      return { code: 'SEMANTIC_INCOMPATIBLE_UNITS', fieldPath: 'intent.calculations', message: 'Calculation operands have unknown or incompatible units.' };
    if (requestedMembers.has(calculation.name) || units.has(calculation.name))
      return { code: 'SEMANTIC_CALCULATION_NAME_CONFLICT', fieldPath: 'intent.calculations', message: 'A calculation name duplicates an existing member.' };
    const calculatedUnit = calculation.operation === 'difference' ? leftUnit : calculation.operation === 'ratio' ? 'ratio' : 'percent';
    if (calculation.unit && calculation.unit !== calculatedUnit)
      return { code: 'SEMANTIC_CALCULATION_UNIT_MISMATCH', fieldPath: 'intent.calculations', message: 'The declared result unit does not match the calculation.' };
    units.set(calculation.name, calculatedUnit);
  }
  return undefined;
}

function calculationUnit(calculation: SemanticCalculation, catalog: SemanticCatalog, calculations: SemanticCalculation[] = []): unknown {
  if (calculation.operation === 'ratio') return 'ratio';
  if (calculation.operation === 'percentage_change') return 'percent';
  const source = memberFrom(catalog, calculation.left);
  const derived = calculations.find((candidate) => candidate.name === calculation.left);
  return source?.meta?.unit ?? (derived ? calculationUnit(derived, catalog, calculations) : calculation.unit);
}

function comparisonCalculations(intent: SemanticAnalyticalIntent, query: Query, periods: PeriodResult[], catalog: SemanticCatalog) {
  if (!intent.operations.includes('comparison')) return { values: [], complete: true };
  const baselineId = intent.comparison?.baseline ?? intent.dateRanges[0]?.id;
  const targetId = intent.comparison?.target ?? intent.dateRanges[1]?.id;
  const baseline = periods.find(({ id }) => id === baselineId);
  const target = periods.find(({ id }) => id === targetId);
  if (!baseline || !target) return { values: [], complete: false };
  const dimensions = query.dimensions ?? [];
  const identity = (row: Record<string, unknown>) => JSON.stringify(dimensions.map((member: string) => row[member]));
  const baselineRows = baseline.result.data as Array<Record<string, unknown>>;
  const targetData = target.result.data as Array<Record<string, unknown>>;
  const baselineIdentities = new Set(baselineRows.map(identity));
  const targetIdentities = new Set(targetData.map(identity));
  if (baselineIdentities.size !== targetIdentities.size || [...baselineIdentities].some((key) => !targetIdentities.has(key)))
    return { values: [], complete: false };
  const targetRows = new Map<string, Record<string, unknown>>(targetData.map((row) => [identity(row), row]));
  const values: Array<Record<string, unknown>> = [];
  let complete = true;
  for (const baseRow of baselineRows) {
    const targetRow = targetRows.get(identity(baseRow));
    if (!targetRow) { complete = false; continue; }
    for (const measure of intent.measures) {
      const definition = memberFrom(catalog, measure);
      const unit = definition?.meta?.unit;
      if (typeof unit !== 'string') { complete = false; continue; }
      const output: Record<string, unknown> = { period: `${baselineId}->${targetId}`, measure, unit, ...(dimensions.length ? Object.fromEntries(dimensions.map((member: string) => [member, baseRow[member]])) : {}) };
      const signed = calculateSemanticValue({ name: 'difference', title: 'difference', operation: 'difference', left: `baseline:${measure}`, right: `target:${measure}`, unit }, { [`baseline:${measure}`]: baseRow[measure], [`target:${measure}`]: targetRow[measure] });
      if (intent.operations.includes('difference')) {
        if (signed.status === 'complete') output.difference = signed.value;
        else complete = false;
      }
      if (intent.operations.includes('percentage_change')) {
        const pct = calculateSemanticValue({ name: 'percentage', title: 'percentage', operation: 'percentage_change', left: `baseline:${measure}`, right: `target:${measure}`, unit: 'percent' }, { [`baseline:${measure}`]: baseRow[measure], [`target:${measure}`]: targetRow[measure] });
        if (pct.status === 'complete') output.percentageChange = pct.value;
        else complete = false;
      }
      values.push(output);
    }
  }
  return { values, complete };
}

function assessResult(query: Query, intent: SemanticAnalyticalIntent, catalog: SemanticCatalog, periods: PeriodResult[]): SemanticEvidenceAssessment {
  const failure = (reason: string, execution: SemanticEvidenceAssessment['execution'] = 'completed'): SemanticEvidenceAssessment => ({
    execution, schema: 'valid', authorization: 'authorized', completeness: 'incomplete', intentSatisfied: false, answerVerified: 'unverified', reason,
  });
  if (periods.some(({ result }) => result?.execution?.status === 'failed')) return failure('query_execution_failed', 'failed');
  if (periods.some(({ result }) => result?.execution?.status !== 'completed')) return failure('query_execution_incomplete', 'invalid');
  if (!periods.length || periods.some(({ result }) => !Array.isArray(result.data) || result.data.length === 0)) return failure('no_result_rows');
  const required = [...new Set([...intent.requiredEvidence, ...intent.measures, ...intent.dimensions])];
  const timeMembers = new Set((query.timeDimensions ?? []).map((item: any) => item.dimension));
  const resultMembers = new Set([
    ...(query.measures ?? []), ...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map((item: any) => item.dimension),
  ]);
  if (required.some((member) => !resultMembers.has(member))) return failure('required_evidence_not_selected_by_query');
  for (const period of periods) {
    const rows = period.result.data as Array<Record<string, unknown>>;
    const keys = Object.keys(rows[0] ?? {});
    const selected = required.map((member) => ({ member, key: keys.find((key) => key === member || key.startsWith(`${member}.`)) }));
    if (selected.some(({ key }) => !key)) return failure('required_member_missing_from_result');
    if (selected.some(({ member }) => !memberFrom(catalog, member))) return failure('required_member_missing_from_catalog', 'invalid');
    if (rows.some((row) => selected.some(({ member, key }) => !Object.prototype.hasOwnProperty.call(row, key!) ||
      (row[key!] == null && (intent.measures.includes(member) || timeMembers.has(member))))))
      return failure('result_member_missing_or_null');
    if (intent.measures.some((member) => rows.some((row) => {
      const key = selected.find((entry) => entry.member === member)?.key;
      return !Number.isFinite(Number(row[key!]));
    }))) return failure('measure_result_not_numeric');
  }
  if (intent.operations.includes('comparison') && (periods.length !== intent.dateRanges.length ||
    intent.dateRanges.some(({ id, start, end }) => !periods.some((period) => period.id === id && period.start === start && period.end === end))))
    return failure('comparison_period_identity_missing');
  if (intent.operations.includes('ranking')) {
    const { member, direction } = intent.sorting!;
    const limit = intent.resultLimit!;
    if (periods.some(({ result }) => result.data.length > limit)) return failure('ranking_limit_not_respected');
    if (periods.some(({ result }) => {
      if (result.data.some((row: Record<string, unknown>) => !/^-?\d+(?:\.\d+)?$/u.test(String(row[member])))) return true;
      const expected = rankSemanticRows(result.data, member, direction, limit);
      return expected.some((row, index) => row !== result.data[index]);
    })) return failure('ranking_order_not_verified');
  }
  return { execution: 'completed', schema: 'valid', authorization: 'authorized', completeness: 'complete', intentSatisfied: true, answerVerified: 'verified', reason: 'validated_intent_query_and_result' };
}

export function createSemanticAnalyticsSubgraph(service: SemanticAnalyticsService) {
  const discover = async (state: SubgraphState) => {
    if (state.catalog) return { catalog: state.catalog };
    const startedAt = performance.now();
    const catalog = await service.discover(state.domain);
    console.info(JSON.stringify({ event: 'semantic_subgraph_stage', stage: 'catalog_discovery', status: 'completed', domainCount: catalog.domains.length, durationMs: Math.round(performance.now() - startedAt) }));
    return { catalog };
  };
  const resolve = async (state: SubgraphState) => {
    if (state.operation !== 'query') return {};
    const parsed = state.intent === undefined
      ? { success: true as const, data: inferredIntent(state.query ?? {}) }
      : semanticAnalyticalIntentSchema.safeParse(state.intent);
    if (!parsed.success) return { validationError: { code: 'SEMANTIC_INTENT_INVALID', fieldPath: parsed.error.issues[0]?.path.join('.'), message: 'The analytical intent does not match its schema.' } };
    const intent = parsed.data as SemanticAnalyticalIntent;
    const validationError = validateIntent(intent, state.query ?? {}, state.catalog!);
    console.info(JSON.stringify({ event: 'semantic_subgraph_stage', stage: 'intent_resolution', status: validationError ? 'invalid' : 'completed', operation: intent.operations.join('+'), selectedMemberIds: [...intent.measures, ...intent.dimensions], validationOutcome: validationError?.code ?? 'valid' }));
    return { resolvedIntent: intent, ...(validationError ? { validationError } : {}) };
  };
  const explain = async (state: SubgraphState) => {
    const startedAt = performance.now();
    const result = state.member ? await service.explain(state.member, state.catalog) : { status: 'unsupported' };
    console.info(JSON.stringify({ event: 'semantic_subgraph_stage', stage: 'member_explanation', status: 'completed', durationMs: Math.round(performance.now() - startedAt) }));
    return { result };
  };
  const execute = async (state: SubgraphState) => {
    const query = state.query ?? {};
    const intent = state.resolvedIntent!;
    const isComparison = intent.operations.includes('comparison');
    const ranges = isComparison
      ? intent.dateRanges
      : [{ id: 'result', start: '', end: '' }];
    const periods: PeriodResult[] = [];
    const startedAt = performance.now();
    for (const period of ranges) {
      const periodQuery = isComparison ? {
        ...query,
        timeDimensions: (query.timeDimensions ?? []).map((time: any) => ({
          ...time,
          ...(time.dimension && time.compareDateRange ? { dateRange: [period.start, period.end] } : {}),
          compareDateRange: undefined,
        })),
      } : query;
      const result = await service.query(periodQuery, state.catalog);
      periods.push({ ...period, result });
      if (result.execution.status !== 'completed') break;
    }
    console.info(JSON.stringify({ event: 'semantic_subgraph_stage', stage: 'cube_execution', status: periods.every(({ result }) => result.execution.status === 'completed') ? 'completed' : 'invalid', operation: intent.operations.join('+'), queryExecutionCount: periods.length, durationMs: Math.round(performance.now() - startedAt) }));
    return { periods };
  };
  const normalize = async (state: SubgraphState) => {
    const intent = state.resolvedIntent!;
    const periods = state.periods ?? [];
    const first = periods[0]?.result;
    if (!first) return { result: { data: [], query: state.query ?? {}, execution: { status: 'failed', error: { code: 'SEMANTIC_QUERY_FAILED', message: 'No query result was produced.' } } } };
    const calculatedPeriods = periods.map((period) => {
      if (period.result.execution.status !== 'completed') return period;
      const data = (period.result.data as Array<Record<string, unknown>>).map((row) => {
        const normalized = { ...row };
        for (const calculation of intent.calculations as SemanticCalculation[]) {
          const computed = calculateSemanticValue(calculation, normalized);
          normalized[calculation.name] = computed.status === 'complete' ? computed.value : null;
        }
        return normalized;
      });
      return { ...period, result: { ...period.result, data } };
    });
    const assessment = assessResult(state.query ?? {}, intent, state.catalog!, calculatedPeriods);
      const comparisonResult = comparisonCalculations(intent, state.query ?? {}, calculatedPeriods, state.catalog!);
    const data = calculatedPeriods.flatMap(({ result }) => result.data ?? []);
    const calculationsComplete = comparisonResult.complete && calculatedPeriods.every(({ result }) => (result.data ?? []).every((row: Record<string, unknown>) =>
      (intent.calculations as SemanticCalculation[]).every(({ name }) => row[name] !== null && row[name] !== undefined)));
    const finalAssessment = !calculationsComplete
      ? { ...assessment, completeness: 'incomplete' as const, intentSatisfied: false, reason: 'derived_calculation_incomplete' }
      : assessment;
    const result = {
      ...first,
      data,
      query: state.query,
      annotation: {
        ...first.annotation,
        measures: {
          ...(first.annotation?.measures ?? {}),
          ...Object.fromEntries((intent.calculations as SemanticCalculation[]).map((calculation) => [calculation.name, {
            type: 'number', title: calculation.title,
            meta: { unit: calculationUnit(calculation, state.catalog!, intent.calculations as SemanticCalculation[]) },
          }])),
        },
      },
      analyticalIntent: intent,
      analyticalResult: {
        periods: calculatedPeriods.map(({ id, start, end, result: periodResult }) => ({
          id, start, end,
          data: (periodResult.data ?? []).map((row: Record<string, unknown>) => ({ ...row })),
          status: periodResult.execution.status,
        })),
        calculations: intent.calculations.map((calculation) => ({ name: calculation.name, operation: calculation.operation, unit: calculation.unit ?? null })),
        comparisons: comparisonResult.values,
        evidenceAssessment: finalAssessment,
      },
      execution: {
        ...first.execution,
        status: calculatedPeriods.some(({ result }) => result.execution.status === 'failed') ? 'failed'
          : calculatedPeriods.every(({ result }) => result.execution.status === 'completed') ? 'completed' : 'invalid',
        queryCount: calculatedPeriods.length,
      },
    };
    console.info(JSON.stringify({ event: 'semantic_subgraph_stage', stage: 'evidence_validation', operation: intent.operations.join('+'), completeness: finalAssessment.completeness, intentSatisfied: finalAssessment.intentSatisfied, reason: finalAssessment.reason, durationMs: 0 }));
    return { result };
  };
  const invalid = async (state: SubgraphState) => ({
    result: {
      data: [], query: state.query ?? {},
      analyticalResult: { evidenceAssessment: { execution: 'invalid', schema: 'valid', authorization: 'authorized', completeness: 'incomplete', intentSatisfied: false, answerVerified: 'unverified', reason: state.validationError!.code } },
      execution: { status: 'invalid', error: { ...state.validationError } },
    },
  });
  const subgraph = new StateGraph(State)
    .addNode('catalog_discovery', discover)
    .addNode('intent_resolution', resolve)
    .addNode('cube_execution', execute)
    .addNode('result_normalization', normalize)
    .addNode('invalid_intent', invalid)
    .addNode('member_explanation', explain)
    .addConditionalEdges(START, () => 'catalog_discovery', { catalog_discovery: 'catalog_discovery' })
    .addConditionalEdges('catalog_discovery', (state) => state.operation === 'discover' ? 'finish' : state.operation === 'explain' ? 'member_explanation' : 'intent_resolution', {
      finish: END, member_explanation: 'member_explanation', intent_resolution: 'intent_resolution',
    })
    .addConditionalEdges('intent_resolution', (state) => state.validationError ? 'invalid_intent' : 'cube_execution', {
      invalid_intent: 'invalid_intent', cube_execution: 'cube_execution',
    })
    .addEdge('cube_execution', 'result_normalization')
    .addEdge('result_normalization', END)
    .addEdge('invalid_intent', END)
    .addEdge('member_explanation', END)
    .compile();

  function invoke(input: { operation: 'discover'; domain?: string }): Promise<SemanticCatalog>;
  function invoke(input: { operation: 'query'; query: SemanticCubeQuery; intent?: unknown; catalog?: SemanticCatalog }): Promise<SemanticQueryResult>;
  function invoke(input: { operation: 'explain'; member: string; catalog?: SemanticCatalog }): Promise<SemanticExplanation>;
  async function invoke(input: Omit<SubgraphState, 'resolvedIntent' | 'validationError' | 'periods' | 'result'>): Promise<SemanticCatalog | SemanticQueryResult | SemanticExplanation> {
      const output = await subgraph.invoke(input as SubgraphState);
      return (input.operation === 'discover' ? output.catalog : output.result) as SemanticCatalog | SemanticQueryResult | SemanticExplanation;
  }
  return { invoke };
}
