import { z } from 'zod';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import type { StructuredDataService } from '../../documents/structured-data.service.js';
import type { TypegraphService } from '../../typegraph/typegraph.service.js';
import type { BackendTools } from './backend-tools.js';
import type { SemanticAnalyticsService, SemanticCatalog } from '../semantic/semantic-analytics.service.js';
import type { StructuredSelection } from '../conversation/structured-selection.js';
import { mergeRetrievalEvidence } from '../graph/retrieval-policy.js';
import { jsonSchema, stripSecurityAnnotations } from './custom-http-tool.js';
import { semanticQueryToolInputSchema } from '../semantic/semantic.schema.js';
import type { SemanticCubeQuery } from '../semantic/semantic.schema.js';
import type { SemanticQueryResult } from '../semantic/semantic.types.js';
import { createSemanticAnalyticsSubgraph } from '../semantic/semantic-analytics-subgraph.js';
import type { AtomicSqlAnalyticsService } from '../semantic/atomic-sql-analytics.service.js';
import { ATOMIC_SQL_BUSINESS_CONTEXT } from '../semantic/atomic-sql-business-context.js';

export const rowFilterSchema = z.object({
  columnName: z.string().min(1).max(250),
  operator: z.enum(['EQ', 'CONTAINS', 'GT', 'GTE', 'LT', 'LTE']),
  value: z.string().max(1000),
});

export const builtinToolSchemas = {
  document_search: z.object({
    query: z.string().min(2).max(600),
    source: z.string().min(1).max(500).optional(),
    documentId: z.string().uuid().optional(),
    folder: z.string().min(1).max(500).optional(),
    mode: z.enum(['relevant', 'document']).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  }),
  list_documents: z.object({}),
  dataset_discovery: z.object({ documentId: z.string().uuid().optional() }),
  structured_data_lookup: z.object({ value: z.string().min(1).max(250) }),
  structured_data_analytics: z.object({
    operation: z.enum(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_BY', 'DISTINCT']),
    columnName: z.string().min(1).max(250).optional(),
    documentId: z.string().uuid().optional(),
    sheetName: z.string().max(250).optional(),
    groupLimit: z.number().int().min(1).max(100).optional(),
    filters: z.array(rowFilterSchema).max(8).optional(),
  }),
  structured_row_lookup: z.object({
    documentId: z.string().uuid().optional(),
    sheetName: z.string().max(250).optional(),
    filters: z.array(rowFilterSchema).min(1).max(8),
    limit: z.number().int().min(1).max(25).optional(),
  }),
  semantic_discover: z.object({ domain: z.enum(['DailyReports', 'FmMonthlyRecords', 'DevamsizRuns', 'DevamsizDeliveryGroups', 'DevamsizRecipientGroups', 'absence']).optional() }),
  semantic_query: semanticQueryToolInputSchema,
  semantic_explain: z.object({ member: z.string().min(1).max(120) }),
  sql_analytics: z.object({ task: z.string().trim().min(1).max(2000) }).strict(),
};

export type ToolCatalogEntry = { id: string; description: string; input: unknown; output?: unknown; version?: number; readOnly?: boolean; source?: string };
export type CachedToolEvidence = {
  toolId: string;
  version: number;
  input: unknown;
  inputSchema?: unknown;
  data: unknown;
  outputSchema?: unknown;
  classification?: string;
  invocationId?: string;
  capturedAt: string;
};
export type ToolEvidenceResult = {
  name: string;
  result: unknown;
  kind?: 'documents' | 'structured' | 'tool';
  classification?: string;
  execution?: {
    status: 'completed' | 'invalid' | 'failed';
    evidence: {
      execution: 'completed' | 'invalid' | 'failed';
      authorization: 'authorized' | 'denied' | 'not_applicable';
      completeness: 'complete' | 'incomplete' | 'not_assessed';
      intentSatisfied: boolean;
      answerVerified: 'verified' | 'unverified' | 'not_applicable';
      reason: string;
    };
  };
  version?: number;
  sourceLimitations?: string[];
  input?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  invocationId?: string;
  capturedAt?: string;
  scope?: { tenantId: string; userId: string };
};
export type ToolExecutionResult =
  | { status: 'executed'; result: ToolEvidenceResult; toolId: string }
  | { status: 'invalid'; missingFields: string[]; validationIssues?: Array<{ path: string; code: string; reason: string }> }
  | { status: 'unavailable' };

export function semanticQueryOutputSchema(result: any) {
  const properties: Record<string, Record<string, unknown>> = {};
  const contract = (type: string, member: any = {}) => ({
    type,
    ...(typeof member?.title === 'string' ? { title: member.title } : {}),
    ...(typeof member?.meta?.unit === 'string' ? { 'x-sitepilot-unit': member.meta.unit } : {}),
    ...(Number.isInteger(member?.meta?.precision) ? { 'x-sitepilot-precision': member.meta.precision } : {}),
    ...(member?.meta?.labels && typeof member.meta.labels === 'object' ? { 'x-sitepilot-labels': member.meta.labels } : {}),
  });
  for (const member of result?.query?.measures ?? [])
    if (typeof member === 'string') properties[member] = contract('number');
  for (const member of result?.query?.dimensions ?? [])
    if (typeof member === 'string') properties[member] = contract('string');
  for (const item of result?.query?.timeDimensions ?? [])
    if (typeof item?.dimension === 'string') properties[item.dimension] = { ...contract('string'), format: 'date-time' };
  for (const [name, member] of Object.entries(result?.annotation?.measures ?? {}) as Array<[string, any]>) {
    const type = String(member?.type).toLowerCase();
    properties[name] = ['number', 'count', 'countdistinct', 'sum', 'avg', 'min', 'max'].includes(type)
      ? contract('number', member)
      : { type: 'string' };
  }
  for (const [name, member] of Object.entries({
    ...(result?.annotation?.dimensions ?? {}),
    ...(result?.annotation?.timeDimensions ?? {}),
  }) as Array<[string, any]>) {
    const type = String(member?.type).toLowerCase();
    properties[name] = type === 'time'
      ? { ...contract('string', member), format: 'date-time' }
      : type === 'number' ? contract('number', member)
        : type === 'boolean' ? { type: 'boolean' }
          : contract('string', member);
  }
  return {
    type: 'object',
    'x-sitepilot-security': 'aggregate',
    properties: {
      data: { type: 'array', items: { type: 'object', properties } },
      analyticalIntent: { type: 'object', 'x-sitepilot-security': 'aggregate' },
      analyticalResult: { type: 'object', 'x-sitepilot-security': 'aggregate' },
    },
  };
}
export type ToolExecutionContext = {
  principal: AuthPrincipal;
  route?: 'workspace' | 'conversation';
  signal: AbortSignal;
  requestId: string;
  invocationId?: string;
  previousSelection?: StructuredSelection;
  maxContextChars: number;
  catalog: ToolCatalogEntry[];
  semanticCatalog?: SemanticCatalog;
  backendTools?: BackendTools;
  progress?: (event: string, data: Record<string, unknown>) => Promise<void> | void;
  audit?: (action: string, details: Record<string, unknown>) => Promise<void> | void;
  restore: (value: unknown, schema?: unknown) => unknown;
  runSqlAnalytics?: (task: string) => Promise<unknown>;
};
export type PlannedToolSelection = { id: string; args: unknown };

export function sqlAnalyticsEvidence(result: unknown) {
  const value = result as {
    columns?: Array<{ name: string; type: string; classification: string }>;
    resultVerification?: { status?: string; contractSatisfied?: boolean; completeness?: string; answerVerification?: string; possibleTruncation?: boolean; empty?: boolean; rowLimit?: number; periodCoverage?: string };
  };
  const properties = Object.fromEntries((value.columns ?? []).map((column) => [column.name, {
    type: column.type === 'integer' || column.type === 'number' ? 'number' : column.type === 'boolean' ? 'boolean' : 'string',
    'x-sitepilot-security': column.classification === 'AGGREGATE' ? 'aggregate' : 'internal',
  }]));
  return {
    name: 'sql_analytics', kind: 'tool' as const, classification: 'AGGREGATE', result,
    outputSchema: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties } } } },
    execution: {
      status: 'completed' as const,
      evidence: {
        execution: 'completed' as const, authorization: 'authorized' as const,
        completeness: value.resultVerification?.possibleTruncation || value.resultVerification?.completeness === 'incomplete' ? 'incomplete' as const :
          value.resultVerification?.completeness === 'complete' ? 'complete' as const : 'not_assessed' as const,
        intentSatisfied: false, answerVerified: 'unverified' as const,
        reason: value.resultVerification?.possibleTruncation ? 'bounded_result_limit_may_truncate_rows' :
          value.resultVerification?.periodCoverage === 'missing' ? 'required_period_value_missing' :
          value.resultVerification?.empty ? 'contract_valid_empty_result' : 'natural_language_intent_unverified',
      },
    },
    sourceLimitations: [value.resultVerification?.possibleTruncation
      ? `The result reached its declared ${value.resultVerification?.rowLimit ?? 'unknown'}-row limit and may be truncated.`
      : value.resultVerification?.periodCoverage === 'missing'
        ? 'One or more required period outputs are NULL or missing, so period coverage is incomplete.'
      : value.resultVerification?.completeness === 'complete'
        ? 'The result matches its declared scalar contract; natural-language intent was not independently verified.'
        : 'The result matches its declared output and group grain; complete period and group coverage was not established.'],
  };
}

type RegisteredTool = {
  id: string;
  progressName?: string;
  version?: number;
  description: string;
  source?: string;
  schema: z.ZodTypeAny;
  authorize: (args: unknown, context: ToolExecutionContext) => boolean;
  execute: (args: any, context: ToolExecutionContext) => Promise<unknown>;
  evidence: (result: unknown, args: unknown, context: ToolExecutionContext) => ToolEvidenceResult;
};

const scoped = (context: ToolExecutionContext) =>
  Boolean(context.principal.tenantId && context.principal.userId);

export function plannedToolSelections(
  plan: {
    operation: string;
    toolId?: string;
    query?: string;
    source?: string;
    args?: Record<string, unknown>;
    steps?: Array<{
      operation: string;
      query?: string;
      source?: string;
      toolId?: string;
      args?: Record<string, unknown>;
    }>;
  },
  message: string,
): PlannedToolSelection[] {
  const selections = plan.operation === 'sequence' ? (plan.steps ?? []) : [plan];
  const planned = selections.flatMap((step) => {
    if (step.operation === 'retrieve')
      return [
        {
          id: 'document_search',
          args: {
            ...(step.args ?? {}),
            query: step.query ?? message,
            ...(step.source ? { source: step.source } : {}),
          },
        },
      ];
    if (step.operation === 'registered_tool' && step.toolId)
      return [{ id: step.toolId, args: step.args ?? {} }];
    return [];
  });
  const seen = new Set<string>();
  return planned.filter((selection) => {
    const args = selection.args && typeof selection.args === 'object' && !Array.isArray(selection.args)
      ? Object.fromEntries(Object.entries(selection.args as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)))
      : selection.args;
    const key = `${selection.id}:${JSON.stringify(args)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function createAgentToolRegistry(deps: {
  typegraph: TypegraphService;
  structuredData?: StructuredDataService;
  backendTools?: BackendTools;
  semanticAnalytics?: SemanticAnalyticsService;
  atomicSqlAnalytics?: AtomicSqlAnalyticsService;
  capabilities?: { semanticAnalytics: boolean; rag: boolean; mcp: boolean; customTools: boolean };
  executionContext?: { conversationId: string; logicalRequestId: string };
}) {
  const builtin = new Map<string, RegisteredTool>();
  const register = (tool: RegisteredTool) => {
    if (builtin.has(tool.id)) throw new Error('DUPLICATE_AGENT_TOOL_ID');
    builtin.set(tool.id, tool);
  };

  const capabilities = deps.capabilities ?? { semanticAnalytics: true, rag: true, mcp: true, customTools: true };
  const atomicSqlReady = Boolean(deps.atomicSqlAnalytics?.isReady);
  if (deps.semanticAnalytics && capabilities.semanticAnalytics && !atomicSqlReady) {
    const semanticSubgraph = createSemanticAnalyticsSubgraph(deps.semanticAnalytics);
    register({
      id: 'semantic_discover',
      source: 'semantic',
      version: 1,
      description: 'Discover the live Atomic semantic catalog before planning structured analytics: domains, measures, dimensions, time fields, units, filters, relationships, and documented limitations. Use this when a requested metric or grouping needs mapping to supported fields; discovery does not require optional filters.',
      schema: builtinToolSchemas.semantic_discover,
      authorize: (_args, context) => scoped(context) && Boolean(context.audit),
      execute: async ({ domain }, context) => {
        await context.audit!('AI_SEMANTIC_DISCOVER', { requestId: context.requestId, domain: domain ?? 'all' });
        return semanticSubgraph.invoke({ operation: 'discover', domain });
      },
      evidence: (result) => ({ name: 'semantic_discover', kind: 'tool', classification: 'AGGREGATE', outputSchema: { type: 'object', 'x-sitepilot-security': 'aggregate' }, result }),
    });
    register({
      id: 'semantic_query',
      source: 'semantic',
      version: 1,
      description: 'Run authorized Atomic semantic analytics after resolving requested metrics to discovered members. Supports database-side aggregation, ranking, grouping, filters, time ranges, comparisons, ratios, and calculations exposed by the semantic model. Optional filters may be omitted. Quantity totals require a single compatible measurement unit; only use verified relationships.',
      schema: builtinToolSchemas.semantic_query,
      authorize: (_args, context) => scoped(context) && Boolean(context.audit),
      execute: async ({ query, intent }: { query: SemanticCubeQuery; intent?: unknown }, context) => {
        const intentOperations = (intent as { operations?: unknown[] } | undefined)?.operations;
        const selectedMembers = [
          ...(query.measures ?? []),
          ...(query.dimensions ?? []),
          ...(query.segments ?? []),
          ...(query.timeDimensions ?? []).map(({ dimension }: { dimension: string }) => dimension),
        ];
        const details = {
          requestId: context.requestId,
          selectedMembers,
          filterMembers: (query.filters ?? []).map(({ member, operator }: { member: string; operator: string }) => ({ member, operator })),
          compareDateRangeCount: (query.timeDimensions ?? []).reduce(
            (count: number, item: { compareDateRange?: unknown[] }) => count + (item.compareDateRange?.length ?? 0), 0,
          ),
        };
        const startedAt = performance.now();
        await context.audit!('AI_SEMANTIC_QUERY_STARTED', {
          ...details,
          ...(Array.isArray(intentOperations) ? { operations: intentOperations } : {}),
        });
        try {
          const result = await semanticSubgraph.invoke({ operation: 'query', query, intent, catalog: context.semanticCatalog });
          const execution = result.execution as { status: string; error?: Record<string, unknown>; queryCount?: number } | undefined;
          const analyticalAssessment = result.analyticalResult?.evidenceAssessment;
          if (execution?.status === 'invalid') {
            await context.audit!('AI_SEMANTIC_QUERY_INVALID', {
              ...details,
              ...(Array.isArray(intentOperations) ? { operations: intentOperations } : {}),
              queryShape: result.query,
              error: execution.error,
              latencyMs: Math.round(performance.now() - startedAt),
            });
          } else if (execution?.status === 'completed') {
            await context.audit!('AI_SEMANTIC_QUERY_COMPLETED', {
              ...details,
              ...(Array.isArray(intentOperations) ? { operations: intentOperations } : {}),
              rowCount: result.data.length,
              queryExecutionCount: execution.queryCount ?? 1,
              evidenceCompleteness: analyticalAssessment?.completeness ?? 'incomplete',
              latencyMs: Math.round(performance.now() - startedAt),
            });
          } else if (execution?.status === 'failed') {
            await context.audit!('AI_SEMANTIC_QUERY_FAILED', {
              ...details,
              ...(Array.isArray(intentOperations) ? { operations: intentOperations } : {}),
              errorCode: execution.error?.code ?? 'SEMANTIC_QUERY_FAILED',
              latencyMs: Math.round(performance.now() - startedAt),
            });
          }
          return result;
        } catch (error) {
          await context.audit!('AI_SEMANTIC_QUERY_FAILED', {
            ...details,
            latencyMs: Math.round(performance.now() - startedAt),
            errorCode: error instanceof Error && /^SEMANTIC_[A-Z0-9_]+$/.test(error.message) ? error.message : 'SEMANTIC_QUERY_FAILED',
          });
          throw error;
        }
      },
      evidence: (result) => ({
        name: 'semantic_query', kind: 'tool', classification: 'AGGREGATE',
        outputSchema: semanticQueryOutputSchema(result), result,
        ...((result as SemanticQueryResult).analyticalResult?.evidenceAssessment ? {
          execution: {
            status: (result as SemanticQueryResult).execution.status,
            evidence: (result as SemanticQueryResult).analyticalResult!.evidenceAssessment,
          },
        } : {}),
      }),
    });
    register({
      id: 'semantic_explain',
      source: 'semantic',
      version: 1,
      description: 'Explain an Atomic semantic member, including its source and calculation.',
      schema: builtinToolSchemas.semantic_explain,
      authorize: (_args, context) => scoped(context) && Boolean(context.audit),
      execute: async ({ member }, context) => {
        await context.audit!('AI_SEMANTIC_EXPLAIN', { requestId: context.requestId, member });
        return semanticSubgraph.invoke({ operation: 'explain', member, catalog: context.semanticCatalog });
      },
      evidence: (result) => ({ name: 'semantic_explain', kind: 'tool', classification: 'AGGREGATE', outputSchema: { type: 'object', 'x-sitepilot-security': 'aggregate' }, result }),
    });
  }

  if (deps.atomicSqlAnalytics?.isReady && capabilities.semanticAnalytics) register({
    id: 'sql_analytics',
    source: 'semantic',
    version: 1,
    description: `Primary Atomic analytics capability. Generates and executes dynamic PostgreSQL queries for authorized aggregations, filters, comparisons, rankings, and cross-domain analysis. Input: task, a self-contained analytical question in natural language, not SQL. Include relevant filters, periods and requested measures. Supported domains and verified business rules: ${ATOMIC_SQL_BUSINESS_CONTEXT}`,
    schema: builtinToolSchemas.sql_analytics,
    authorize: (_args, context) => scoped(context) && Boolean(context.audit) && Boolean(context.runSqlAnalytics),
    execute: async (args: z.infer<typeof builtinToolSchemas.sql_analytics>, context) => {
      await context.audit!('AI_SQL_ANALYTICS_STARTED', { requestId: context.requestId });
      const startedAt = performance.now();
      try {
        const result = await context.runSqlAnalytics!(args.task);
        const value = result as { rows?: unknown[] };
        await context.audit!('AI_SQL_ANALYTICS_COMPLETED', { requestId: context.requestId, rowCount: value.rows?.length ?? 0, durationMs: Math.round(performance.now() - startedAt) });
        return result;
      } catch (error) {
        await context.audit!('AI_SQL_ANALYTICS_FAILED', { requestId: context.requestId, durationMs: Math.round(performance.now() - startedAt), errorCode: 'SQL_ANALYTICS_FAILED' });
        throw error;
      }
    },
    evidence: sqlAnalyticsEvidence,
  });

  if (capabilities.rag) register({
    id: 'document_search',
    progressName: 'documentSearch',
    description: 'Retrieve authorized indexed document passages by content, document ID, exact or partial filename, prior authorized document reference, or persisted storage folder. If a filename matches multiple active documents, ask which one. Use document mode for whole-document requests; it pages active chunks within the available context and reports measured coverage. Folder metadata comes from the stored document record; the TypeGraph collection is identified separately. A PDF narrative is document content; structured dataset tools are only for actual CSV/Excel rows and columns.',
    schema: builtinToolSchemas.document_search,
    authorize: (_args, context) => scoped(context),
    execute: async ({ query, source, documentId, folder, mode = 'relevant', offset = 0 }, context) => {
      const startedAt = performance.now();
      const documentMode = mode === 'document';
      const contextLimit = Math.max(1, Math.floor(context.maxContextChars * 0.6));
      const emptyResult = () => ({
        query,
        hits: [] as Awaited<ReturnType<TypegraphService['searchDocuments']>>['hits'],
        timing: { embeddingMs: 0, retrievalMs: 0, searchMs: 0 },
        diagnostics: { candidateDocumentCount: 0, returnedChunkCount: 0, activeChunkCount: 0, belowThresholdChunkCount: 0, acceptedChunkCount: 0 },
      });
      const needDocumentResolution = Boolean(source || documentId || folder || documentMode);
      const listed = needDocumentResolution
        ? (await deps.typegraph.listDocuments(context.principal.tenantId, context.principal.userId)).documents
        : [];
      const normalize = (value: string) => value.normalize('NFC').toLocaleLowerCase();
      const listedMetadata = needDocumentResolution
        ? await deps.typegraph.getAuthorizedDocumentMetadata(listed.map((document) => document.id), context.principal.tenantId)
        : [];
      const metadataById = new Map(listedMetadata.map((item) => [item.documentId, item]));
      const folderDocuments = folder
        ? listed.filter((document) => normalize(metadataById.get(document.id)?.storageFolder ?? '').includes(normalize(folder)))
        : listed;
      if (folder && !folderDocuments.length) return { ...emptyResult(), resolution: { status: 'not_found' } };
      let resolvedDocument = documentId ? folderDocuments.find((document) => document.id === documentId) : undefined;
      if (documentId && !resolvedDocument) return { ...emptyResult(), resolution: { status: 'not_found' } };
      if (!documentId && source) {
        const requested = normalize(source.trim());
        const exact = folderDocuments.filter((document) => normalize(document.name) === requested);
        const matches = exact.length ? exact : folderDocuments.filter((document) => normalize(document.name).includes(requested));
        if (matches.length > 1)
          return { ...emptyResult(), resolution: { status: 'ambiguous', candidates: matches.slice(0, 8).map(({ id, name }) => ({ id, name, ...metadataById.get(id) })) } };
        resolvedDocument = matches[0];
        if (!resolvedDocument) return { ...emptyResult(), resolution: { status: 'not_found' } };
      }

      const search = (searchQuery: string, ids?: string[], pageOffset = 0) =>
        deps.typegraph.searchDocuments(
          searchQuery,
          documentMode ? 4 : source ? 64 : 8,
          context.principal.tenantId,
          context.principal.userId,
          context.signal,
          documentMode ? 0 : undefined,
          pageOffset,
          documentMode ? 32 : 8,
          ids,
        );
      const allHits = new Map<string, Awaited<ReturnType<TypegraphService['searchDocuments']>>['hits'][number]>();
      let candidateDocumentCount = 0;
      let returnedChunkCount = 0;
      let activeChunkCount = 0;
      let belowThresholdChunkCount = 0;
      let embeddingMs = 0;
      let retrievalMs = 0;
      let nextOffset = Math.max(0, offset);
      let pagesProcessed = 0;
      let result: ReturnType<typeof emptyResult> & {
        documentLocations?: Awaited<ReturnType<TypegraphService['getAuthorizedDocumentMetadata']>>;
        resolution?: { status: string; candidates?: Array<{ id: string; name: string }> };
      } = emptyResult();

      if (documentMode && !resolvedDocument) {
        const discovery = await search(source ? `${query} ${source}` : query, folder ? folderDocuments.map((document) => document.id) : undefined);
        result = discovery;
        embeddingMs += discovery.timing.embeddingMs;
        retrievalMs += discovery.timing.retrievalMs;
        const discoveredIds = [...new Set(discovery.hits.map((hit) => hit.citation.documentId))];
        if (discoveredIds.length > 1) {
          const names = new Map(listed.map(({ id, name }) => [id, name]));
          return { ...result, resolution: { status: 'ambiguous', candidates: discoveredIds.slice(0, 8).map((id) => ({ id, name: names.get(id) ?? id, ...metadataById.get(id) })) } };
        }
        if (discoveredIds.length === 1) resolvedDocument = folderDocuments.find((item) => item.id === discoveredIds[0]);
        if (!resolvedDocument && folderDocuments.length === 1) resolvedDocument = folderDocuments[0];
        if (!resolvedDocument) return { ...result, resolution: { status: 'not_found' } };
      }

      const metadata = resolvedDocument
        ? (await deps.typegraph.getAuthorizedDocumentMetadata([resolvedDocument.id], context.principal.tenantId))[0]
        : undefined;
      const allowedIds = resolvedDocument ? [resolvedDocument.id] : folder ? folderDocuments.map((document) => document.id) : undefined;
      const retrievalQuery = documentMode && resolvedDocument
        ? resolvedDocument.name
        : source ? `${query} ${source}` : query;
      const maxPages = documentMode
        ? Math.max(1, Math.min(32, Math.ceil(Math.max((metadata?.indexedChunkCount ?? 32) - offset, 1) / 32)))
        : 1;

      for (let page = 0; page < maxPages; page++) {
        const pageResult = await search(retrievalQuery, allowedIds, nextOffset);
        result = pageResult;
        pagesProcessed++;
        embeddingMs += pageResult.timing.embeddingMs;
        retrievalMs += pageResult.timing.retrievalMs;
        candidateDocumentCount = Math.max(candidateDocumentCount, pageResult.diagnostics.candidateDocumentCount);
        returnedChunkCount += pageResult.diagnostics.returnedChunkCount;
        activeChunkCount += pageResult.diagnostics.activeChunkCount;
        belowThresholdChunkCount += pageResult.diagnostics.belowThresholdChunkCount;
        let newHits = 0;
        for (const hit of pageResult.hits) {
          const key = `${hit.citation.documentId}:${hit.citation.documentVersionId ?? 'legacy'}:${hit.citation.chunkId ?? hit.citation.chunkIndex}`;
          if (!allHits.has(key)) newHits++;
          allHits.set(key, hit);
        }
        nextOffset += pageResult.diagnostics.returnedChunkCount;
        const chars = [...allHits.values()].reduce((sum, hit) => sum + hit.content.length, 0);
        if (!documentMode || pageResult.diagnostics.returnedChunkCount < 32 || newHits === 0 || chars >= contextLimit) break;
      }

      const orderedHits = [...allHits.values()].sort((a, b) => a.citation.chunkIndex - b.citation.chunkIndex);
      const hits = mergeRetrievalEvidence([orderedHits], metadata?.indexedChunkCount ?? orderedHits.length, contextLimit)
        .sort((a, b) => a.citation.chunkIndex - b.citation.chunkIndex);
      const included = new Set(hits.map((hit) => hit.citation.chunkId ?? `${hit.citation.documentId}:${hit.citation.chunkIndex}`));
      const expectedChunks = metadata?.indexedChunkCount ?? null;
      const complete = documentMode && offset === 0 && expectedChunks !== null && included.size === expectedChunks && allHits.size === expectedChunks;
      const coverage = documentMode
        ? { offset, nextOffset, pageSize: 32, pagesProcessed, expectedChunks, returnedChunks: allHits.size, includedChunks: included.size, complete }
        : undefined;
      const documentIds = [...new Set([
        ...hits.map((hit) => hit.citation.documentId),
        ...(resolvedDocument ? [resolvedDocument.id] : folder ? folderDocuments.map((document) => document.id) : []),
      ])];
      const documentLocations = await deps.typegraph.getAuthorizedDocumentMetadata(documentIds, context.principal.tenantId);
      result = {
        ...result,
        query,
        hits,
        timing: {
          embeddingMs,
          retrievalMs,
          searchMs: Math.max(0, Math.round(performance.now() - startedAt)),
        },
        diagnostics: {
          candidateDocumentCount,
          returnedChunkCount,
          activeChunkCount,
          belowThresholdChunkCount,
          acceptedChunkCount: hits.length,
        },
        documentLocations,
      };
      console.info(JSON.stringify({
        event: 'document_retrieval_diagnostic',
        requestId: context.requestId,
        route: context.route ?? 'workspace',
        selectedToolId: 'document_search',
        retrievalMode: mode,
        offset: coverage?.offset ?? 0,
        candidateDocumentCount: result.diagnostics.candidateDocumentCount,
        returnedChunkCount: result.diagnostics.returnedChunkCount,
        activeChunkCount: result.diagnostics.activeChunkCount,
        belowThresholdChunkCount: result.diagnostics.belowThresholdChunkCount,
        acceptedChunkCount: result.hits.length,
        includedChunkCount: coverage?.includedChunks ?? result.hits.length,
        expectedChunkCount: coverage?.expectedChunks ?? null,
        pageCount: coverage?.pagesProcessed ?? 1,
        documents: [...new Map(result.hits.map((hit) => [hit.citation.documentId, {
          documentId: hit.citation.documentId,
          documentVersionId: hit.citation.documentVersionId ?? null,
          indexGeneration: Number.isInteger(hit.metadata.indexGeneration) ? hit.metadata.indexGeneration : null,
        }])).values()],
        providerTrust: await deps.typegraph.providerTrust(),
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      }));
      return { ...result, ...(coverage ? { coverage } : {}) };
    },
    evidence: (result: any, args: any) => ({
      name: 'documentSearch',
      kind: 'documents',
      result,
      ...(result.resolution?.status === 'not_found'
        ? { sourceLimitations: ['No matching authorized active document was resolved; do not substitute an unrelated document.'] }
        : args.mode === 'document' && !result.coverage?.complete
          ? { sourceLimitations: [args.source
            ? `Retrieved ${result.coverage?.includedChunks ?? 0} of ${result.coverage?.expectedChunks ?? 'an unknown number of'} indexed chunks into the answer context. The next bounded page starts at offset ${result.coverage?.nextOffset ?? 0}. Do not report a document-wide count or imply the summary covers the entire document.`
            : 'Whole-document retrieval did not include all indexed chunks. Do not report document-wide counts or imply complete coverage.'] }
          : {}),
    }),
  });
  if (capabilities.rag) register({
    id: 'list_documents',
    description: 'List authorized active indexed files for workspace inventory, document resolution, or stored-folder location. Results distinguish the ICN AI TypeGraph collection from the actual DTOS or LOCAL storage provider and persisted folder metadata.',
    schema: builtinToolSchemas.list_documents,
    authorize: (_args, context) => scoped(context),
    execute: async (_args, context) => {
      const listed = await deps.typegraph.listDocuments(context.principal.tenantId, context.principal.userId);
      const metadata = await deps.typegraph.getAuthorizedDocumentMetadata(
        listed.documents.map((document) => document.id),
        context.principal.tenantId,
      );
      const byId = new Map(metadata.map((document) => [document.documentId, document]));
      return {
        ...listed,
        documents: listed.documents.map((document) => ({ ...document, ...(byId.get(document.id) ?? {}) })),
      };
    },
    evidence: (result) => ({ name: 'listDocuments', kind: 'structured', result }),
  });
  if (capabilities.rag && deps.structuredData) {
    register({
      id: 'dataset_discovery',
      progressName: 'datasetDiscovery',
      description: 'List authorized CSV/Excel datasets and their actual sheet columns only when the user asks which structured datasets are available. Do not use this to answer questions about prose, PDF contents, or personnel mentioned in documents.',
      schema: builtinToolSchemas.dataset_discovery,
      authorize: (_args, context) => scoped(context),
      execute: async ({ documentId }, context) => ({
        datasets: await deps.structuredData!.discoverDatasets(context.principal.tenantId, documentId),
      }),
      evidence: (result) => ({ name: 'datasetDiscovery', kind: 'structured', result }),
    });
    register({
      id: 'structured_data_lookup',
      progressName: 'structuredDataLookup',
      description: 'Search authorized structured rows for an exact cell value.',
      schema: builtinToolSchemas.structured_data_lookup,
      authorize: (_args, context) => scoped(context),
      execute: async ({ value }, context) =>
        (await deps.structuredData!.lookup(value, context.principal.tenantId)) ?? { hits: [] },
      evidence: (result) => ({ name: 'structuredDataLookup', kind: 'structured', result }),
    });
    register({
      id: 'structured_data_analytics',
      progressName: 'structuredDataAnalytics',
      description: 'Run tenant-scoped COUNT, SUM, AVG, MIN, MAX, GROUP_BY or DISTINCT over actual columns from registered CSV/Excel structured rows; use only when an authorized dataset and matching column exist.',
      schema: builtinToolSchemas.structured_data_analytics,
      authorize: (_args, context) => scoped(context),
      execute: async (args, context) =>
        deps.structuredData!.aggregate(args.operation, args.columnName, context.principal.tenantId, {
          ...(args.documentId ? { documentId: args.documentId } : {}),
          ...(args.sheetName ? { sheetName: args.sheetName } : {}),
          ...(args.groupLimit ? { groupLimit: args.groupLimit } : {}),
          ...(context.previousSelection ? { selection: context.previousSelection } : {}),
          filters: args.filters ?? [],
        }),
      evidence: (result) => ({
        name: 'structuredDataAnalytics',
        kind: 'structured',
        classification: 'AGGREGATE',
        result,
        // This tool returns bounded aggregate results, not raw source rows.
        outputSchema: { type: 'object', 'x-sitepilot-security': 'aggregate' },
      }),
    });
    register({
      id: 'structured_row_lookup',
      progressName: 'structuredRowLookup',
      description: 'Find authorized structured rows using bounded schema column filters.',
      schema: builtinToolSchemas.structured_row_lookup,
      authorize: (_args, context) => scoped(context),
      execute: async (args, context) =>
        deps.structuredData!.lookupRows(
          args.filters,
          context.principal.tenantId,
          {
            ...(args.documentId ? { documentId: args.documentId } : {}),
            ...(args.sheetName ? { sheetName: args.sheetName } : {}),
          },
          args.limit ?? 10,
        ),
      evidence: (result) => ({ name: 'structuredRowLookup', kind: 'structured', result }),
    });
  }

  async function catalog(principal: AuthPrincipal): Promise<ToolCatalogEntry[]> {
    const custom = (await deps.backendTools?.catalog(principal)) ?? [];
    const builtinCatalog = [...builtin.values()].map(({ id, description, schema, version, source }) => ({
      id,
      description,
      input: z.toJSONSchema(schema),
      readOnly: true,
      source: source ?? 'RAG',
      ...(version !== undefined ? { version } : {}),
    }));
    const enabledCustom = custom.filter(({ id, source }) =>
      id.startsWith('mcp_') || source === 'MCP_CLIENT'
        ? capabilities.mcp
        : capabilities.customTools,
    );
    return [...builtinCatalog, ...enabledCustom];
  }

  function resolve(id: string, context: ToolExecutionContext, catalogEntry?: ToolCatalogEntry): RegisteredTool | undefined {
    const tool = builtin.get(id);
    if (tool) return tool;
    const entry = catalogEntry ?? context.catalog.find((item) => item.id === id);
    if (!entry || !deps.backendTools) return undefined;
    return {
      id,
      description: entry.description,
      schema: jsonSchema(stripSecurityAnnotations(entry.input)),
      authorize: (_args, current) =>
        scoped(current) && current.catalog.some((item) => item.id === id && item.version === entry.version),
      execute: (args, current) =>
        deps.backendTools!.execute({ id, args }, current.principal, current.signal, undefined, {
          snapshotVersion: entry.version,
          conversationId: deps.executionContext?.conversationId,
          logicalRequestId: deps.executionContext?.logicalRequestId ?? current.requestId,
        }),
      evidence: (result) => ({
        name: id,
        kind: 'tool',
        version: entry.version,
        result,
      }),
    };
  }

  async function execute(selection: PlannedToolSelection, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const catalogEntry = context.catalog.find((item) => item.id === selection.id);
    const tool = resolve(selection.id, context, catalogEntry);
    if (!tool) return { status: 'unavailable' as const };
    if (!tool.authorize({}, context)) throw new Error('REGISTERED_TOOL_UNAUTHORIZED');
    const inputSchema = catalogEntry?.input;
    const restoredArgs = context.restore(selection.args, inputSchema);
    const parsed = tool.schema.safeParse(restoredArgs);
    if (!parsed.success) {
      const validationIssues = parsed.error.issues.slice(0, 12).map((issue) => ({
        path: issue.path.map((part) => typeof part === 'number' ? '[]' : typeof part === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(part) ? part : '*').join('.'),
        code: issue.code,
        reason: issue.message.slice(0, 180),
      }));
      const schema = catalogEntry?.input as
        | { required?: unknown[] }
        | undefined;
      const args = restoredArgs && typeof restoredArgs === 'object'
        ? restoredArgs as Record<string, unknown>
        : {};
      const requiredMissing = Array.isArray(schema?.required)
        ? schema.required.filter((field): field is string => typeof field === 'string' && !(field in args))
        : [];
      const invalidFields = parsed.error.issues.flatMap((issue) => {
        const field = issue.path.filter((part): part is string => typeof part === 'string').join('.');
        return field ? [field] : [];
      });
      const semanticQueryShape = selection.id === 'semantic_query'
        ? (value: unknown) => {
            const query = value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>).query
              : undefined;
            if (!query || typeof query !== 'object' || Array.isArray(query))
              return { queryType: query === null ? 'null' : Array.isArray(query) ? 'array' : typeof query };
            const object = query as Record<string, unknown>;
            const member = (value: unknown) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(value) ? value : undefined;
            return {
              queryKeys: Object.keys(object).sort(),
              members: Object.fromEntries(['measures', 'dimensions', 'segments'].flatMap((key) =>
                Array.isArray(object[key]) ? [[key, object[key].map(member).filter(Boolean)]] : [])),
              filters: Array.isArray(object.filters) ? object.filters.slice(0, 20).map((filter) => ({
                member: member((filter as Record<string, unknown>)?.member) ?? null,
                operator: typeof (filter as Record<string, unknown>)?.operator === 'string' ? (filter as Record<string, unknown>).operator : null,
                valuesType: Array.isArray((filter as Record<string, unknown>)?.values) ? 'array' : typeof (filter as Record<string, unknown>)?.values,
              })) : [],
              timeDimensions: Array.isArray(object.timeDimensions) ? object.timeDimensions.slice(0, 3).map((dimension) => ({
                dimension: member((dimension as Record<string, unknown>)?.dimension) ?? null,
                keys: dimension && typeof dimension === 'object' ? Object.keys(dimension).sort() : [],
              })) : [],
            };
          }
        : undefined;
      console.info(JSON.stringify({
        event: 'agent_tool_argument_validation_failed',
        requestId: context.requestId,
        toolId: selection.id,
        validationSchema: 'registered_tool_input',
        validationIssues,
        ...(semanticQueryShape ? {
          plannedArgumentShape: semanticQueryShape(selection.args),
          restoredArgumentShape: semanticQueryShape(restoredArgs),
        } : {}),
      }));
      return {
        status: 'invalid' as const,
        missingFields: [...new Set([...requiredMissing, ...invalidFields])],
        validationIssues,
      };
    }
    if (!tool.authorize(parsed.data, context)) throw new Error('REGISTERED_TOOL_UNAUTHORIZED');
    const progressName = tool.progressName ?? tool.id;
    await context.progress?.('tool-start', { toolName: progressName });
    const result = await tool.execute(parsed.data, context);
    const resolution = result && typeof result === 'object' ? (result as any).resolution : undefined;
    if (resolution?.status === 'ambiguous' && Array.isArray(resolution.candidates)) {
      const candidates = resolution.candidates
        .filter((candidate: any) => typeof candidate?.name === 'string')
        .slice(0, 8)
        .map((candidate: any) => `${candidate.name} [document ID ${candidate.id}]${candidate.storageFolder ? ` (${candidate.storageProvider ?? 'storage'} folder: ${candidate.storageFolder})` : ''}`);
      await context.progress?.('tool-finish', { toolName: progressName, status: 'clarification_required' });
      return {
        status: 'invalid' as const,
        missingFields: [`Which document should I use? ${candidates.join('; ')}`],
      };
    }
    const evidence = tool.evidence(result, parsed.data, context);
    const execution = evidence.execution ?? {
      status: 'completed' as const,
      evidence: { execution: 'completed' as const, authorization: 'authorized' as const,
        completeness: 'not_assessed' as const, intentSatisfied: false, answerVerified: 'unverified' as const,
        reason: 'Coverage requires assessment.' },
    };
    await context.progress?.('tool-finish', { toolName: progressName, status: execution.status });
    return {
      status: 'executed' as const,
      result: {
        ...evidence,
        execution,
        ...(tool.version !== undefined ? { version: tool.version } : {}),
        input: parsed.data,
        capturedAt: new Date().toISOString(),
        ...(inputSchema ? { inputSchema } : {}),
        ...(catalogEntry?.output ? { outputSchema: catalogEntry.output } : {}),
        ...(context.invocationId ? { invocationId: context.invocationId } : {}),
        scope: { tenantId: context.principal.tenantId, userId: context.principal.userId },
      },
      toolId: tool.id,
    };
  }

  return { catalog, execute };
}
