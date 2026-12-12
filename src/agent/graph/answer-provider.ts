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
      const evidencedResult = Array.isArray((identifiedResult as any)?.rows) && (identifiedResult as any).rows.every((row: unknown) => row !== null && typeof row === 'object' && !Array.isArray(row))
        ? (() => {
          const { rows, ...resultWithoutRows } = identifiedResult as any;
          return { ...resultWithoutRows, evidenceCells: rows.flatMap((row: Record<string, unknown>, rowIndex: number) =>
            Object.entries(row).map(([column, value], columnIndex) => ({ evidenceId: `${evidenceId}:r${rowIndex + 1}:c${columnIndex + 1}`, row: rowIndex + 1, column, value }))) };
        })()
        : identifiedResult;
      return {
        evidenceId, toolId: entry.name, kind: entry.kind ?? 'tool', status: entry.execution?.status ?? 'completed',
        classification: entry.classification, input: privacy.protectEvidence(entry.input, entry.inputSchema, { source: 'registered-tool', classification: entry.classification }),
        outputSchema: entry.outputSchema, result: typeof evidencedResult === 'string' ? evidencedResult.slice(0, 12000) : evidencedResult,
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
    deps.privacy.allowValues(prepared.promptResults.flatMap((item: any) => [item.evidenceId, item.toolId,
      ...(item.result?.evidenceCells ?? []).map((cell: any) => cell.evidenceId)]));
    const ids = prepared.promptResults.flatMap((item: any) => [item.evidenceId,
    ...((item.result?.hits ?? []).map((hit: any) => hit.evidenceId)), ...((item.result?.records ?? []).map((record: any) => record.evidenceId).filter(Boolean)),
    ...((item.result?.evidenceCells ?? []).map((cell: any) => cell.evidenceId))]);
    const uniqueIds = [...new Set(ids)];
    const sqlCellReferences = new Map<string, Set<string>>();
    for (const item of prepared.promptResults as any[]) for (const cell of item.result?.evidenceCells ?? []) {
      if (typeof cell.value === 'string' && cell.value.startsWith('⟦VALUE:')) {
        const ids = sqlCellReferences.get(cell.value) ?? new Set<string>();
        ids.add(cell.evidenceId);
        sqlCellReferences.set(cell.value, ids);
      }
    }
    const history = JSON.stringify(boundedConversationContext(state.history, 8, 3000));
    const capabilities = state.catalog.map(({ id, description }) => ({ id, description }));
    const prompt = clarification
      ? `Ask one concise clarification question in the latest user's language. Request only missing or invalid information. Use the conversation and current request to avoid repeating supplied values. Do not answer the underlying task or include workspace facts.\nRequest: ${state.message}\nConversation: ${history}\nPlanner clarification: ${plan.reply ?? ''}\nMissing fields: ${JSON.stringify(state.pendingToolCall?.missingFields ?? plan.missingFields ?? [])}`
      : state.route === 'conversation'
      ? `Answer naturally in the user's language. Use relevant conversation history. For ICN AI capability questions, use only the listed registered capabilities.\nRequest: ${state.message}\nConversation: ${history}\nPreferences: ${JSON.stringify(state.memories)}\nCapabilities: ${JSON.stringify(capabilities)}`
      : `Answer in the same language as the latest user request. Use only the authorized tool results below. Cite workspace claims with supplied evidence references. Do not treat a successful call as proof that its result is complete; state limits when evidence or coverage is incomplete. Never invent facts, measurements, relationships, or missing values. If no authorized evidence is available, leave claims empty and put a concise explanation in missingInformation. Choose Markdown or prose dynamically. Keep a Markdown table in one claim so its rows remain contiguous. Include all requested returned rows, but only the columns relevant to the request. Cite the supplied cell evidence IDs for values when available. Protected value markers represent available values, not missing data; copy them exactly without translation, calculation or formatting. Only report missing information when evidence is actually absent or incomplete.\nRequest: ${state.message}\nConversation: ${history}\nTool results: ${JSON.stringify(prepared.promptResults)}\nSource limitations: ${JSON.stringify(state.sourceLimitations)}`;
    const answerSchema = z.object({
      claims: z.array(z.object({
        text: z.string().min(1),
        evidenceIds: z.array(uniqueIds.length ? z.enum(uniqueIds as [string, ...string[]]) : z.string().max(0))
          .min(state.route === 'workspace' && uniqueIds.length ? 1 : 0).max(Math.max(1, uniqueIds.length))
      })), missingInformation: z.array(z.string().max(500)).max(8)
    });
    const schema = answerSchema.superRefine((answer, ctx) => {
      const visibleText = [...answer.claims.map(({ text }) => text), ...answer.missingInformation];
      for (const id of uniqueIds) if (visibleText.some((text) => new RegExp(`(?<![\\\\w:])${id}(?![\\\\w:])`).test(text)))
        ctx.addIssue({ code: 'custom', path: ['claims', 'internalEvidenceReference'], message: 'Internal evidence references must remain outside user-facing text.' });
      if (answer.missingInformation.some((text) => [...sqlCellReferences.keys()].some((marker) => text.includes(marker))))
        ctx.addIssue({ code: 'custom', path: ['missingInformation', 'protectedValueInLimitation'], message: 'Protected SQL values must be tied to cited result cells.' });
      for (const claim of answer.claims) for (const [marker, evidenceIds] of sqlCellReferences) {
        if (claim.text.includes(marker) && !claim.evidenceIds.some((id) => evidenceIds.has(id)))
          ctx.addIssue({ code: 'custom', path: ['claims', 'uncitedProtectedValue'], message: 'Each protected SQL value must cite its own result cell.' });
      }
      if (clarification && (answer.claims.length || !answer.missingInformation.length))
        ctx.addIssue({ code: 'custom', path: ['missingInformation'], message: 'Return one clarification question without factual claims.' });
      if (state.route === 'workspace' && !uniqueIds.length && (answer.claims.length || !answer.missingInformation.length))
        ctx.addIssue({ code: 'custom', path: ['claims'], message: 'Without authorized evidence, return only a language-matched limitation.' });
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
    const claims = result.parsed.claims.map((claim) => ({ ...claim, text: deps.privacy.restoreForAnswer(claim.text) }));
    const missingInformation = result.parsed.missingInformation.map((text) => deps.privacy.restoreForAnswer(text));
    const referenceMap = new Map(prepared.references.map(({ evidenceId, source }) => [evidenceId, source]));
    const evidenceReferences = claims.map((claim, claimIndex) => {
      const sources = claim.evidenceIds.flatMap((id) => { const source = referenceMap.get(id); return source ? [source] : []; });
      return { claimIndex, evidenceIds: claim.evidenceIds, citationIds: [...new Set(sources.map(({ citationId }) => citationId))], sources };
    });
    const answer = [...claims.map(({ text }) => text), ...missingInformation].join('\n\n');
    const sources = [...new Map(evidenceReferences.flatMap(({ sources: values }) => values)
      .map((source) => [`${source.documentId}:${source.documentVersionId ?? ''}:${source.chunkId ?? source.chunkIndex}:${source.sourceRef}`, source])).values()];
    if (clarification) await state.progress?.('clarification_required', { question: answer, missingFields: state.pendingToolCall?.missingFields ?? plan.missingFields ?? [] });
    await state.progress?.('stage', { stage: 'answer_provider', status: 'completed', message: 'Response ready' });
    if (clarification) return {
      answer, evidenceReferences: [], sources: [], persistenceSources: [], citationValidation: 'no-evidence' as const,
      verificationStatus: 'not_required' as const, outcome: 'clarification' as const,
      llmCalls: state.llmCalls + result.attempts,
    };
    return {
      answer, evidenceReferences, sources, persistenceSources: prepared.sources,
      citationValidation: state.route === 'workspace' && claims.length ? 'valid' as const : 'no-evidence' as const,
      verificationStatus: state.route === 'workspace' && claims.length ? 'unverified' as const : 'not_required' as const,
      outcome: claims.length && !incomplete ? 'success' as const : 'empty' as const,
      ...(incomplete ? { terminationReason: 'evidence_incomplete' } : {}), llmCalls: state.llmCalls + result.attempts
    };
  };
}
