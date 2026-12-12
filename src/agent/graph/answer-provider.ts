import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { RuntimeModelSnapshot } from '../../llm-admin/runtime-model.js';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import type { GraphSource, GraphUsage, GraphProgress } from './graph-model-types.js';
import type { AgentPlan } from './planner-node.js';
import type { ToolCatalogEntry, ToolEvidenceResult } from '../tools/tool-registry.js';
import type { PrivacyGateway } from '../../privacy/privacy-gateway.js';
import { createLangGraphModel } from './model-factory.js';
import { ANSWER_SYSTEM_PROMPT } from './agent-prompts.js';
import { normalizeUsage } from './graph-usage.js';
import { structuredOutputMethod } from '../../llm-admin/model-capabilities.js';
import { boundedConversationContext } from './retrieval-policy.js';
import { invokeStructuredOutput } from './structured-output.js';

type Turn = { role: 'user' | 'assistant'; content: string };
type Reference = { evidenceId: string; source: GraphSource };

function toolResultsPrompt(results: ToolEvidenceResult[], privacy: PrivacyGateway, principal: AuthPrincipal, classifications: Map<string, string>) {
  const references: Reference[] = [];
  let evidenceIndex = 0;
  let citationIndex = 0;
  const sources = new Map<string, GraphSource>();
  const promptResults = results.filter((entry) =>
    !(entry.kind === 'documents' && !((entry.result as any)?.hits?.length))).map((entry, resultIndex) => {
      if (!entry.scope || entry.scope.tenantId !== principal.tenantId || entry.scope.userId !== principal.userId)
        throw new Error('TOOL_RESULT_SCOPE_MISMATCH');
      if (entry.execution && (entry.execution.status !== 'completed' || entry.execution.evidence.authorization !== 'authorized'))
        return undefined;
      const result: any = entry.result;
      const data = entry.kind === 'documents' && Array.isArray(result?.hits)
        ? {
          ...result, hits: result.hits.map((hit: any) => {
            const id = `E${++evidenceIndex}`;
            const citation = hit?.citation;
            if (citation && typeof citation.documentId === 'string' && typeof citation.filename === 'string' && Number.isInteger(citation.chunkIndex) && typeof hit.sourceRef === 'string') {
              const key = `${citation.documentId}:${citation.documentVersionId ?? ''}:${citation.chunkId ?? citation.chunkIndex}:${hit.sourceRef}`;
              let source = sources.get(key);
              if (!source) {
                source = { ...citation, citationId: `C${++citationIndex}`, filename: citation.filename, sourceRef: hit.sourceRef, chunkIndex: citation.chunkIndex } as GraphSource;
                sources.set(key, source);
              }
              references.push({ evidenceId: id, source });
            }
            const classification = classifications.get(String(citation?.documentId)) ?? 'UNKNOWN';
            return {
              evidenceId: id, sourceRef: privacy.mask(String(hit.sourceRef ?? ''), { source: 'document', documentClassification: classification }),
              citation: { ...citation, filename: privacy.mask(String(citation?.filename ?? ''), { source: 'document', documentClassification: classification }) },
              content: privacy.mask(String(hit.content ?? '').slice(0, 4000), { source: 'document', documentClassification: classification, unstructured: true })
            };
          })
        }
        : result;
      const evidenceId = `T${++evidenceIndex}`;
      const recordSources = (((result as any)?.records ?? []) as any[]).flatMap((record, index) =>
        record?.source ? [{ source: record.source, evidenceId: `${evidenceId}:S${index + 1}` }] : []);
      const referenceSources = [
        ...((result as any)?.sources ?? []).map((source: any) => ({ source, evidenceId })),
        ...recordSources,
        ...((result as any)?.record?.source ? [{ source: (result as any).record.source, evidenceId }] : []),
        ...(((result as any)?.group?.sources ?? []).map((source: any) => ({ source, evidenceId }))),
      ];
      references.push(...referenceSources.flatMap(({ source, evidenceId: sourceEvidenceId }: any) => {
        if (!source || typeof source.documentId !== 'string' || typeof source.filename !== 'string' || typeof source.sourceRef !== 'string' || !Number.isInteger(source.chunkIndex)) return [];
        const key = `${source.documentId}:${source.documentVersionId ?? ''}:${source.chunkId ?? source.chunkIndex}:${source.sourceRef}`;
        let resolved = sources.get(key);
        if (!resolved) { resolved = { ...source, citationId: `C${++citationIndex}` } as GraphSource; sources.set(key, resolved); }
        return [{ evidenceId: sourceEvidenceId, source: resolved }];
      }));
      const protectedResult = entry.kind === 'documents' ? undefined : entry.kind === 'structured' && Array.isArray((data as any)?.records)
        ? JSON.stringify({
          ...(data as any), records: (data as any).records.map((record: any) => {
            const classification = classifications.get(String(record.documentId ?? record.source?.documentId));
            return JSON.parse(privacy.protectEvidence(record, undefined, { source: 'document', documentClassification: classification }));
          })
        })
        : privacy.protectEvidence(data, entry.outputSchema, { source: 'registered-tool', classification: entry.classification });
      let safeResult: any = data;
      if (typeof protectedResult === 'string') {
        try { safeResult = JSON.parse(protectedResult); } catch { safeResult = protectedResult; }
      }
      const identifiedResult = entry.kind === 'structured' && Array.isArray((safeResult as any)?.records)
        ? { ...(safeResult as any), records: (safeResult as any).records.map((record: any, index: number) => ({ ...record, evidenceId: `${evidenceId}:S${index + 1}` })) }
        : safeResult;
      return {
        evidenceId, toolId: entry.name, kind: entry.kind ?? 'tool', status: entry.execution?.status ?? 'completed',
        classification: entry.classification, input: privacy.protectEvidence(entry.input, entry.inputSchema, { source: 'registered-tool', classification: entry.classification }),
        outputSchema: entry.outputSchema, result: typeof identifiedResult === 'string' ? identifiedResult.slice(0, 12000) : identifiedResult,
        capturedAt: entry.capturedAt,
      };
    }).filter(Boolean);
  return { promptResults, references, sources: [...sources.values()] };
}

export function createAnswerProvider(deps: {
  privacy: Pick<PrivacyGateway, 'protectEvidence' | 'restoreForAnswer' | 'mask' | 'setDestination' | 'allowValues' | 'invoke' | 'setExecutionStage'>;
  model?: import('./graph-model-types.js').AnswerModel;
  onUsage?: (record: GraphUsage) => Promise<void> | void;
  resolveDocumentClassifications?: (ids: string[], tenantId: string) => Promise<Map<string, string>>;
}) {
  return async (state: {
    route: 'conversation' | 'workspace'; plan?: AgentPlan; message: string; history: Turn[];
    memories: Array<{ category: string; content: string }>; catalog: ToolCatalogEntry[]; toolResults: ToolEvidenceResult[];
    principal: AuthPrincipal; signal: AbortSignal; requestId: string; runtime: { answer: RuntimeModelSnapshot };
    sourceLimitations: string[]; pendingToolCall: { missingFields: string[] } | null; progress?: GraphProgress;
    consumeLlmCall?: () => void; llmCalls: number; startedAt: number;
  }) => {
    deps.privacy.setExecutionStage('answer_provider');
    deps.privacy.setDestination(state.runtime.answer);
    const plan: AgentPlan = state.plan ?? { route: state.route, contextRelevant: false, operation: 'respond' };
    const startProgress = () => state.progress?.('stage', { stage: 'answer_provider', status: 'in_progress', message: 'Preparing response' });
    await startProgress();
    const clarification = plan.operation === 'clarify';
    const documentIds = [...new Set(state.toolResults.flatMap((item) => item.kind === 'documents'
      ? ((item.result as any)?.hits ?? []).map((hit: any) => hit?.citation?.documentId)
      : item.kind === 'structured' ? ((item.result as any)?.records ?? []).map((record: any) => record?.documentId ?? record?.source?.documentId) : [])
      .filter((id: unknown): id is string => typeof id === 'string'))];
    const classifications = deps.resolveDocumentClassifications && documentIds.length
      ? await deps.resolveDocumentClassifications(documentIds, state.principal.tenantId) : new Map<string, string>();
    const prepared = toolResultsPrompt(state.toolResults, deps.privacy as PrivacyGateway, state.principal, classifications);
    const executionIncomplete = state.toolResults.some((item) => item.execution &&
      (item.execution.status !== 'completed' || item.execution.evidence.authorization !== 'authorized' ||
        item.execution.evidence.completeness === 'incomplete'));
    const incomplete = executionIncomplete || (!prepared.promptResults.length &&
      (plan.evidenceAssessment?.status === 'partial' || plan.evidenceAssessment?.status === 'insufficient'));
    const sourceIds = [...new Set(prepared.references.map(({ evidenceId }) => evidenceId))];
    deps.privacy.allowValues([...sourceIds, ...prepared.promptResults.flatMap((item: any) => [item.evidenceId, item.toolId])]);
    const protectedResults = JSON.stringify(prepared.promptResults);
    const referencePattern = /⟦VALUE:(?:STRING|NUMBER|DATE):[^⟧]*⟧|\[FR_[^\]]+\]/g;
    const allowedReferences = new Set(protectedResults.match(referencePattern) ?? []);
    const history = JSON.stringify(boundedConversationContext(state.history, 8, 3000));
    const capabilities = state.catalog.map(({ id, description }) => ({ id, description }));
    const prompt = clarification
      ? `Return an empty sourceIds array. Ask one concise clarification question in the latest user's language. Request only missing or invalid information. Use the conversation and current request to avoid repeating supplied values. Do not answer the underlying task or include workspace facts.\nRequest: ${state.message}\nConversation: ${history}\nPlanner clarification: ${plan.reply ?? ''}\nMissing fields: ${JSON.stringify(state.pendingToolCall?.missingFields ?? plan.missingFields ?? [])}`
      : state.route === 'conversation'
      ? `Return an empty sourceIds array. Answer naturally in the user's language. Use relevant conversation history. For ICN AI capability questions, use only the listed registered capabilities.\nRequest: ${state.message}\nConversation: ${history}\nPreferences: ${JSON.stringify(state.memories)}\nCapabilities: ${JSON.stringify(capabilities)}`
      : `Answer naturally in the latest user's language using only the authorized tool results. Choose the layout dynamically and include all requested available rows. Protected value markers are available values: copy them verbatim into the answer. An authorized backend restores them after generation. Do not describe masking or restoration, or treat protected markers as missing data. Never invent values or calculate with opaque markers. Explain genuine missing evidence or coverage limits only when relevant. Return sourceIds only for document evidence actually used; do not put internal evidence IDs in the answer. If no authorized results are available, explain that limitation.\nRequest: ${state.message}\nConversation: ${history}\nTool results: ${protectedResults}\nAvailable document source IDs: ${JSON.stringify(sourceIds)}\nSource limitations: ${JSON.stringify(state.sourceLimitations)}`;
    const answerSchema = z.object({
      answer: z.string().min(1),
      sourceIds: z.array(z.string())
    });
    const schema = answerSchema.superRefine((output, ctx) => {
      if (output.sourceIds.some((id) => !sourceIds.includes(id)) ||
          ((clarification || state.route === 'conversation') && output.sourceIds.length))
        ctx.addIssue({ code: 'custom', path: ['sourceIds'], message: 'Use only available document source IDs.' });
      if (state.route === 'workspace' && !clarification &&
          (output.answer.match(referencePattern) ?? []).some((reference) => !allowedReferences.has(reference)))
        ctx.addIssue({ code: 'custom', path: ['answer', 'unauthorizedProtectedReference'], message: 'Use only protected references from the authorized results.' });
    });
    const model = (deps.model ?? createLangGraphModel(state.runtime.answer)).withStructuredOutput(answerSchema, {
      ...(structuredOutputMethod(state.runtime.answer) ? { method: structuredOutputMethod(state.runtime.answer) } : {}), strict: false, includeRaw: true,
    });
    const startedAt = performance.now();
    const result = await invokeStructuredOutput({
      node: 'answer', schemaName: 'answerSchema', schema, runtime: state.runtime.answer,
      requestId: state.requestId, messages: [new SystemMessage(ANSWER_SYSTEM_PROMPT), new HumanMessage(prompt)],
      beforeAttempt: state.consumeLlmCall,
      invoke: (messages) => deps.privacy.invoke(model, messages, { signal: state.signal }, 'answer', state.runtime.answer)
    });
    await deps.onUsage?.({
      requestId: state.requestId, role: 'ANSWER', usage: normalizeUsage((result.raw as any)?.raw?.usage_metadata),
      latencyMs: performance.now() - startedAt, status: 'success'
    });
    const answer = deps.privacy.restoreForAnswer(result.parsed.answer);
    const selectedIds = [...new Set(result.parsed.sourceIds)];
    const sources = [...new Map(prepared.references.filter(({ evidenceId }) => selectedIds.includes(evidenceId))
      .map(({ source }) => [source.citationId, source])).values()];
    // Preserve the existing API/persistence contract for actual document citations only.
    const evidenceReferences = sources.length ? [{ claimIndex: 0, evidenceIds: selectedIds,
      citationIds: sources.map(({ citationId }) => citationId), sources }] : [];
    if (clarification) await state.progress?.('clarification_required', { question: answer, missingFields: state.pendingToolCall?.missingFields ?? plan.missingFields ?? [] });
    await state.progress?.('stage', { stage: 'answer_provider', status: 'completed', message: 'Response ready' });
    if (clarification) return {
      answer, evidenceReferences: [], sources: [], persistenceSources: [], citationValidation: 'no-evidence' as const,
      verificationStatus: 'not_required' as const, outcome: 'clarification' as const,
      llmCalls: state.llmCalls + result.attempts,
    };
    return {
      answer, evidenceReferences, sources, persistenceSources: prepared.sources,
      citationValidation: sources.length ? 'valid' as const : 'no-evidence' as const,
      verificationStatus: state.route === 'workspace' && prepared.promptResults.length ? 'unverified' as const : 'not_required' as const,
      outcome: (state.route === 'conversation' || prepared.promptResults.length > 0) && !incomplete ? 'success' as const : 'empty' as const,
      ...(incomplete ? { terminationReason: 'evidence_incomplete' } : {}), llmCalls: state.llmCalls + result.attempts
    };
  };
}
