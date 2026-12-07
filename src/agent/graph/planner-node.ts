import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import type { RuntimeModelSnapshot } from '../../llm-admin/runtime-model.js';
import type { StructuredSelection } from '../conversation/structured-selection.js';
import { createLangGraphModel } from './model-factory.js';
import { buildPlannerPrompt, PLANNER_SYSTEM_PROMPT } from './agent-prompts.js';
import { boundedConversationContext } from './retrieval-policy.js';
import { normalizeUsage } from './graph-usage.js';
import { structuredOutputMethod } from '../../llm-admin/model-capabilities.js';
import type { GraphProgress, GraphUsage, PlannerModel } from './graph-model-types.js';
import type { CachedToolEvidence, ToolCatalogEntry } from '../tools/tool-registry.js';
import { AgentRequestFailure } from './provider-errors.js';
import { CustomToolError } from '../tools/custom-http-tool.js';
import type { PrivacyGateway } from '../../privacy/privacy-gateway.js';
import { invokeStructuredOutput } from './structured-output.js';

const planStepSchema = z.object({
  operation: z.enum(['retrieve', 'registered_tool']),
  query: z.string().max(600).optional(),
  source: z.string().min(1).max(500).optional(),
  toolId: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,63}$/)
    .optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});

const evidenceAssessmentSchema = z.object({
  status: z.enum(['sufficient', 'partial', 'insufficient']),
  evidenceIds: z.array(z.string().max(40)).max(24),
  gaps: z.array(z.string().max(300)).max(8),
});

function resultSummary(evidence: CachedToolEvidence) {
  const data = evidence.data as any;
  if (evidence.toolId !== 'semantic_query') return undefined;
  const query = data?.query ?? {};
  const firstRow = Array.isArray(data?.data) ? data.data[0] : undefined;
  const member = (value: unknown) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(value)
    ? value
    : undefined;
  return {
    executionStatus: ['completed', 'invalid'].includes(data?.execution?.status) ? data.execution.status : 'unknown',
    ...(data?.execution?.error && typeof data.execution.error === 'object' ? {
      queryError: {
        code: typeof data.execution.error.code === 'string' ? data.execution.error.code : 'SEMANTIC_QUERY_INVALID',
        ...(typeof data.execution.error.fieldPath === 'string' ? { fieldPath: data.execution.error.fieldPath } : {}),
        message: typeof data.execution.error.message === 'string' ? data.execution.error.message.slice(0, 300) : 'Cube rejected the query.',
      },
    } : {}),
    resultRowCount: Array.isArray(data?.data) ? data.data.length : null,
    resultMembers: firstRow && typeof firstRow === 'object' ? Object.keys(firstRow).map(member).filter(Boolean) : [],
    measures: Array.isArray(query.measures) ? query.measures.map(member).filter(Boolean) : [],
    dimensions: Array.isArray(query.dimensions) ? query.dimensions.map(member).filter(Boolean) : [],
    timeDimensions: Array.isArray(query.timeDimensions) ? query.timeDimensions.map((item: any) => ({
      dimension: member(item?.dimension) ?? null,
      granularity: typeof item?.granularity === 'string' ? item.granularity : null,
      hasDateRange: item?.dateRange !== undefined,
      comparisonRangeCount: Array.isArray(item?.compareDateRange) ? item.compareDateRange.length : 0,
    })) : [],
    filters: Array.isArray(query.filters) ? query.filters.map((filter: any) => ({
      member: member(filter?.member) ?? null,
      operator: typeof filter?.operator === 'string' ? filter.operator : null,
    })) : [],
    comparisonRangeCount: Array.isArray(query.compareDateRange) ? query.compareDateRange.length :
      ((query.timeDimensions as Array<{ compareDateRange?: unknown[] }> | undefined) ?? []).reduce((count, item) => count + (item.compareDateRange?.length ?? 0), 0),
  };
}

function safeSummaryStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(safeSummaryStrings);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...safeSummaryStrings(item)]);
}

export const planSchema = z.object({
  operation: z.enum(['respond', 'retrieve', 'registered_tool', 'sequence', 'clarify']),
  query: z.string().max(600).optional(),
  source: z.string().min(1).max(500).optional(),
  toolId: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,63}$/)
    .optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(planStepSchema).min(2).max(4).optional(),
  reply: z.string().max(500).optional(),
  evidenceAssessment: evidenceAssessmentSchema.optional(),
  recoveryAction: z.enum(['retry', 'alternative', 'partial', 'stop']).optional(),
});
export type AgentPlan = z.infer<typeof planSchema>;

export type PlannerState = {
  message: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  memories: Array<{ category: string; content: string }>;
  previousSelection?: StructuredSelection;
  previousContext?: {
    summary?: string;
    entities?: string[];
    sources?: Array<{ documentId?: string; filename: string; sourceRef: string }>;
  };
  principal: AuthPrincipal;
  signal: AbortSignal;
  requestId: string;
  runtime: { planner: RuntimeModelSnapshot };
  catalog: ToolCatalogEntry[];
  toolEvidence?: CachedToolEvidence[];
  semanticDiscovery?: unknown;
  pendingToolCall?: {
    toolId: string;
    args: Record<string, unknown>;
    missingFields: string[];
    intent: string;
    attempts: number;
  } | null;
  recoveryContext?: {
    category: string;
    failedToolId?: string;
    retrySafe: boolean;
    attemptedQuery?: string;
    source?: string;
    documentId?: string;
    mode?: 'relevant' | 'document';
    offset?: number;
    attemptedCalls?: string[];
    availableStrategies?: string[];
    remainingExecutionAttempts?: number;
  };
  progress?: GraphProgress;
  llmCalls: number;
};

export function createPlannerNode(deps: {
  privacy: Pick<PrivacyGateway, 'protectEvidence' | 'setDestination' | 'allowValues' | 'invoke'> &
    Partial<Pick<PrivacyGateway, 'setExecutionStage'>>;
  model?: PlannerModel;
  onUsage?: (record: GraphUsage) => Promise<void> | void;
  onDiagnostic?: (diagnostic: {
    requestId: string;
    tenantId: string;
    availableToolIds: string[];
    selectedOperation: string;
    selectedToolId?: string;
    schemaValidationOutcome: string;
  }) => Promise<void> | void;
}) {
  let invocation = 0;
  return async (state: PlannerState) => {
    const iteration = ++invocation;
    deps.privacy.setExecutionStage?.('planner');
    deps.privacy.setDestination(state.runtime.planner);
    await state.progress?.('stage', {
      stage: 'planning',
      status: 'in_progress',
      message: 'Planning authorized evidence retrieval',
    });
    const conversation = boundedConversationContext(state.history, 8, 3000).map((turn) => ({
      role: turn.role,
      content: turn.content,
    }));
    const maskedMessage = state.message;
    const catalog = state.catalog.map(({ id, description, input, output }) => ({
      id,
      description,
      input,
      ...(output ? { output } : {}),
    }));
    const discoveryData = state.semanticDiscovery ?? (state.toolEvidence ?? [])
      .filter((item) => item.toolId === 'semantic_discover')
      .flatMap((item) => item.data ? [item.data] : [])
      .at(-1);
    const semanticCatalogValues = [discoveryData]
      .flatMap((data) => {
        const domains = (data as { domains?: Array<{ name?: unknown; measures?: Array<Record<string, unknown>>; dimensions?: Array<Record<string, unknown>>; segments?: Array<Record<string, unknown>> }> } | null)?.domains ?? [];
        return domains.flatMap((domain) => [domain.name, ...(domain.measures ?? []), ...(domain.dimensions ?? []), ...(domain.segments ?? [])]
          .flatMap((member) => typeof member === 'string' ? [member] : member && typeof member === 'object'
            ? [(member as Record<string, unknown>).name, (member as Record<string, unknown>).title, (member as Record<string, unknown>).type, (member as Record<string, unknown>).description].filter((value): value is string => typeof value === 'string')
            : []));
      });
    const recovery = state.recoveryContext as (PlannerState['recoveryContext'] & {
      validationIssues?: Array<{ path?: unknown; code?: unknown }>;
    }) | undefined;
    deps.privacy.allowValues([
      ...state.catalog.map((tool) => tool.id),
      ...(state.toolEvidence ?? []).map((item) => item.toolId),
      ...(state.pendingToolCall?.toolId ? [state.pendingToolCall.toolId] : []),
      ...semanticCatalogValues,
      ...(state.toolEvidence ?? []).flatMap((evidence) => {
        const summary = resultSummary(evidence);
        return summary ? safeSummaryStrings(summary) : [];
      }),
      ...(typeof recovery?.category === 'string' ? [recovery.category] : []),
      ...(typeof recovery?.failedToolId === 'string' ? [recovery.failedToolId] : []),
      ...(recovery?.validationIssues ?? []).flatMap((issue) => [issue.path, issue.code]
        .filter((value): value is string => typeof value === 'string')),
    ]);
    const protectedSemanticDiscovery = discoveryData === undefined ? undefined : deps.privacy.protectEvidence(
      discoveryData,
      { type: 'object', 'x-sitepilot-security': 'aggregate' },
      { source: 'registered-tool', classification: 'AGGREGATE' },
    );
    const selection = state.previousSelection ?? null;
    const previousContext = state.previousContext ?? {};
    const maskedSelection = JSON.stringify(selection);
    const maskedPreviousContext = JSON.stringify(previousContext);
    const pendingToolCall = state.pendingToolCall
      ? {
          ...state.pendingToolCall,
          args: state.pendingToolCall.args,
        }
      : null;
    const compatibleToolEvidence = (state.toolEvidence ?? [])
      .filter((evidence) =>
        state.catalog.some((tool) => tool.id === evidence.toolId && tool.version === evidence.version),
      )
      .map((evidence) => {
        const summary = resultSummary(evidence);
        return {
          toolId: evidence.toolId,
          version: evidence.version,
          ...(summary ? { resultSummary: summary } : {}),
          input: deps.privacy.protectEvidence(evidence.input, evidence.inputSchema, { source: 'registered-tool', classification: evidence.classification }),
          inputSchema: evidence.inputSchema,
          capturedAt: evidence.capturedAt,
          outputSchema: evidence.outputSchema,
          data: deps.privacy.protectEvidence(evidence.data, evidence.outputSchema, { source: 'registered-tool', classification: evidence.classification }),
        };
      });
    const prompt = `${buildPlannerPrompt({
      catalog,
      compatibleToolEvidence,
      semanticDiscovery: protectedSemanticDiscovery,
      pendingToolCall,
      recoveryContext: state.recoveryContext,
      conversation,
      priorSelection: maskedSelection,
      priorContext: maskedPreviousContext,
      memories: state.memories.map((memory) => ({ category: memory.category, content: memory.content })),
      message: maskedMessage,
      })}\nFor evidence completeness, use any semantic resultSummary to check whether the executed query covered the requested operation. Protected values are present even when their placeholders are not readable. A queryError means execution failed: correct the reported query field using the discovered catalog and Cube query schema, or stop if the request cannot be expressed. Do not mark failed execution as sufficient. Ask for more data only when the summary shows a missing measure, period, grouping, or filter.`;
    const method = structuredOutputMethod(state.runtime.planner);
    const model = (deps.model ?? createLangGraphModel(state.runtime.planner)).withStructuredOutput(
      planSchema,
      { ...(method ? { method } : {}), strict: false, includeRaw: true },
    );
    const startedAt = performance.now();
    let validated: { parsed: AgentPlan; raw: unknown; attempts: number };
    try {
      validated = await invokeStructuredOutput({
        node: 'planner', schemaName: 'planSchema', schema: planSchema,
        runtime: state.runtime.planner, requestId: state.requestId,
        messages: [new SystemMessage(PLANNER_SYSTEM_PROMPT), new HumanMessage(prompt)],
        invoke: (messages) => deps.privacy.invoke(model, messages, { signal: state.signal }, 'planner', state.runtime.planner),
      });
      await deps.onUsage?.({
        requestId: state.requestId,
        role: 'PLANNER',
        usage: normalizeUsage((validated.raw as any)?.raw?.usage_metadata),
        latencyMs: performance.now() - startedAt,
        status: 'success',
      });
    } catch (error) {
      await deps.onUsage?.({
        requestId: state.requestId,
        role: 'PLANNER',
        latencyMs: performance.now() - startedAt,
        status: 'failed',
        error,
      });
      throw error;
    }
    const plan = validated.parsed;
    const selectedToolIds = plan.operation === 'registered_tool'
      ? (plan.toolId ? [plan.toolId] : [])
      : plan.operation === 'sequence'
        ? (plan.steps ?? []).filter((step) => step.operation === 'registered_tool').flatMap((step) => step.toolId ? [step.toolId] : [])
        : [];
    const discoveryDomains = (discoveryData as { domains?: unknown[] } | undefined)?.domains;
    console.info(JSON.stringify({
      event: 'agent_planner_decision',
      requestId: state.requestId,
      iteration,
      availableToolIds: state.catalog.map(({ id }) => id),
      operation: plan.operation,
      selectedToolIds,
      semanticDiscoveryAvailable: Boolean(discoveryDomains?.length),
      semanticDiscoveryDomainCount: discoveryDomains?.length ?? 0,
      schemaValidationOutcome: 'valid',
      structuredOutputAttempts: validated.attempts,
      latencyMs: Math.round(performance.now() - startedAt),
    }));
    await deps.onDiagnostic?.({
      requestId: state.requestId,
      tenantId: state.principal.tenantId,
      availableToolIds: state.catalog.map((tool) => tool.id),
      selectedOperation: plan.operation,
      ...(plan.operation === 'registered_tool' && plan.toolId ? { selectedToolId: plan.toolId } : {}),
      schemaValidationOutcome: 'valid',
    });
    if (plan.operation === 'registered_tool' && !plan.toolId)
      throw new AgentRequestFailure('INVALID_MODEL_OUTPUT');
    if (selectedToolIds.some((id) => !id || !state.catalog.some((tool) => tool.id === id)))
      throw new CustomToolError('TOOL_UNAVAILABLE');
    if (plan.operation === 'sequence' && !plan.steps) throw new AgentRequestFailure('INVALID_MODEL_OUTPUT');
    await state.progress?.('stage', {
      stage: 'planning',
      status: 'completed',
      message: 'Evidence plan ready',
    });
    return { plan, llmCalls: state.llmCalls + validated.attempts };
  };
}
