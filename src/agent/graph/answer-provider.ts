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

function localeFor(message: string) {
  return /[\u0600-\u06ff]/u.test(message) ? 'ar-SA' : /[ıİşŞğĞüÜöÖçÇ]/u.test(message) ? 'tr-TR'
    : /[\u0400-\u04ff]/u.test(message) ? 'ru-RU' : /\b(?:bir|ve|ile|bu|hangi|hangileri|kaç|nedir|nasıl|mı|mi|mu|mü)\b/iu.test(message) ? 'tr-TR' : 'en-US';
}

function formatNumber(value: unknown, locale: string, precision?: number) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value);
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return text;
  const number = Number(text);
  if (!Number.isFinite(number)) return text;
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: Number.isInteger(precision) ? precision : 4,
    ...(Number.isInteger(precision) ? { minimumFractionDigits: precision } : {}),
  }).format(number);
}

function toolResultsPrompt(results: ToolEvidenceResult[], privacy: PrivacyGateway, principal: AuthPrincipal, classifications: Map<string, string>) {
  const references: Reference[] = [];
  let evidenceIndex = 0;
  let citationIndex = 0;
  const sources = new Map<string, GraphSource>();
  const promptResults = results.filter((entry) => entry.name !== 'semantic_discover' &&
    !(entry.kind === 'documents' && !((entry.result as any)?.hits?.length))).map((entry, resultIndex) => {
      if (!entry.scope || entry.scope.tenantId !== principal.tenantId || entry.scope.userId !== principal.userId)
        throw new Error('TOOL_RESULT_SCOPE_MISMATCH');
      if (entry.execution && (entry.execution.status !== 'completed' || entry.execution.evidence.authorization === 'denied'))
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
        record?.source ? [{ source: record.source, evidenceId: `S${index + 1}` }] : []);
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
        ? { ...(safeResult as any), records: (safeResult as any).records.map((record: any, index: number) => ({ ...record, evidenceId: `S${index + 1}` })) }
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

function renderInventory(result: ToolEvidenceResult | undefined) {
  if (!result) return undefined;
  const data: any = result.result;
  if (result.name === 'listDocuments' && Array.isArray(data?.documents))
    return data.documents.map((document: any) => `${document.name ?? document.filename ?? document.id ?? 'Untitled document'}${document.storageFolder ? ` — ${document.storageFolder}` : ''}`).join('\n') || 'There are no indexed documents in this workspace.';
  if (result.name === 'datasetDiscovery' && Array.isArray(data?.datasets))
    return data.datasets.map((dataset: any) => `${dataset.filename}: ${(dataset.sheets ?? []).map((sheet: any) => `${sheet.sheetName}: ${(sheet.columns ?? []).join(', ')}`).join('; ')}`).join('\n') || 'There are no authorized structured datasets in this workspace.';
  return undefined;
}

function renderStructuredRows(result: ToolEvidenceResult | undefined, privacy: PrivacyGateway, classifications: Map<string, string>) {
  if (!result || result.name !== 'structuredRowLookup') return undefined;
  const data = result.result as any;
  const records = Array.isArray(data?.records) ? data.records : [];
  if (!records.length || records.some((record: any) => !Array.isArray(record?.cells) ||
    !classifications.has(String(record.documentId ?? record.source?.documentId)))) return undefined;
  const rows = records.map((record: any) => {
    const classification = classifications.get(String(record.documentId ?? record.source?.documentId));
    const protectedRecord = JSON.parse(privacy.protectEvidence(record, undefined, { source: 'document', documentClassification: classification }));
    return privacy.restoreForAnswer(protectedRecord) as typeof record;
  });
  if (/\[(?:REDACTED|REDACTED_SECRET)\]/u.test(JSON.stringify(rows))) return undefined;
  const headers = [...new Set(rows.flatMap((record: any) => record.cells.map((cell: any) => String(cell.columnName))))];
  const renderedRows = rows.map((record: any) => {
    const values = new Map(record.cells.map((cell: any) => [String(cell.columnName), String(cell.value ?? '')]));
    return `| ${headers.map((header) => String(values.get(header) ?? '').replaceAll('|', '\\|')).join(' | ')} |`;
  });
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...renderedRows].join('\n');
}

export function renderSqlResult(result: ToolEvidenceResult | undefined, message: string, privacy: PrivacyGateway) {
  if (!result || result.name !== 'sql_analytics' || !result.outputSchema) return undefined;
  const data = result.result as any;
  if (data?.execution?.status !== 'completed' || !Array.isArray(data.rows) || !Array.isArray(data.columns)) return undefined;
  if (data?.sqlReview?.decision !== 'accept') return undefined;
  const rowsSchema = (result.outputSchema as any).properties?.rows;
  if (!rowsSchema) return undefined;
  const protectedRows = privacy.protectEvidence(data, result.outputSchema, { source: 'registered-tool', classification: result.classification });
  if (typeof protectedRows !== 'string' || /\[(?:REDACTED|REDACTED_SECRET)\]/u.test(protectedRows)) return undefined;
  const protectedEnvelope = JSON.parse(protectedRows);
  if (!Array.isArray(protectedEnvelope?.rows)) return undefined;
  const protectedResult = protectedEnvelope.rows as typeof data.rows;
  const restored = { ...data, rows: privacy.restoreForAnswer(protectedResult) as typeof data.rows };
  const shape = (value: any) => {
    const columns = Array.isArray(value?.columns) ? value.columns : [];
    const rows = Array.isArray(value?.rows) ? value.rows : [];
    const marker = /⟦VALUE:|\[FR_|\[REDACTED/u;
    return {
      columnCount: columns.length,
      rowCount: rows.length,
      markedColumnNames: columns.filter((column: any) => marker.test(String(column?.name))).length,
      markedRowKeys: rows.reduce((count: number, row: any) => count + Object.keys(row ?? {}).filter((key) => marker.test(key)).length, 0),
      missingColumnCells: rows.reduce((count: number, row: any) => count + columns.filter(
        (column: any) => !row || !Object.hasOwn(row, column?.name),
      ).length, 0),
    };
  };
  console.info(JSON.stringify({
    event: 'sql_renderer_shape_trace',
    raw: shape(data),
    protected: shape({ ...data, rows: protectedResult }),
    restored: shape(restored),
  }));
  console.info(JSON.stringify({
    event: 'sql_renderer_restoration_debug',
    hasRedacted: /\[(?:REDACTED|REDACTED_SECRET)\]/u.test(JSON.stringify(restored.rows)),
    hasUnresolvedReference: /⟦VALUE:|\[FR_/u.test(JSON.stringify(restored.rows)),
    rowsValid: Array.isArray(restored?.rows),
    columnsValid: Array.isArray(restored?.columns),
    rowCount: restored?.rows?.length,
    columnCount: restored?.columns?.length,
    missingColumnCells: Array.isArray(restored?.rows) && Array.isArray(restored?.columns)
      ? restored.rows.reduce((count: number, row: any) => count + restored.columns.filter(
        (column: any) => !row || !Object.hasOwn(row, column.name),
      ).length, 0)
      : null,
  }));
  if (/\[(?:REDACTED|REDACTED_SECRET)\]|⟦VALUE:|\[FR_/u.test(JSON.stringify(restored.rows))) return undefined;
  if (!Array.isArray(restored.rows) || !Array.isArray(restored.columns) || !restored.columns.length) return undefined;
  const names = restored.columns.map((column: any) => column?.name);
  if (names.some((name: unknown) => typeof name !== 'string' || !name.trim()) || new Set(names).size !== names.length ||
    restored.rows.some((row: any) => !row || typeof row !== 'object' || names.some((name: string) => !Object.hasOwn(row, name)))) return undefined;
  const locale = localeFor(message);
  const label = (name: string) => String((result.outputSchema as any)?.properties?.rows?.items?.properties?.[name]?.title ??
    name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toLocaleUpperCase(locale)));
  const missing = locale === 'tr-TR' ? 'Veri yok' : locale === 'ar-SA' ? 'لا توجد قيمة' : 'No value';
  const rows = restored.rows as Array<Record<string, unknown>>;
  if (rows.length === 0) return locale === 'tr-TR' ? 'Sorgu tamamlandı. Belirtilen koşullarla eşleşen kayıt bulunamadı.'
    : locale === 'ar-SA' ? 'تم تنفيذ الاستعلام بنجاح، ولم توجد سجلات تطابق الشروط.'
    : locale === 'ru-RU' ? 'Запрос выполнен. Подходящих записей нет.'
    : 'The query completed successfully. No records matched the conditions.';
  if (rows.length === 1) return rows[0] && restored.columns.map((column: any) => {
    const precision = (result.outputSchema as any)?.properties?.rows?.items?.properties?.[column.name]?.['x-sitepilot-precision'];
    const raw = rows[0]![column.name];
    const value = raw === null || raw === undefined || raw === '' ? missing
      : column.type === 'number' || column.type === 'integer' ? formatNumber(raw, locale, precision) : String(raw);
    return `${label(column.name)}: ${value}`;
  }).join('; ') + '.';
  return rows.map((row, index) => `${index + 1}. ${restored.columns.map((column: any) => {
    const precision = (result.outputSchema as any)?.properties?.rows?.items?.properties?.[column.name]?.['x-sitepilot-precision'];
    const raw = row[column.name];
    const value = raw === null || raw === undefined || raw === '' ? missing
      : column.type === 'number' || column.type === 'integer' ? formatNumber(raw, locale, precision) : String(raw);
    return `${label(column.name)}: ${value}`;
  }).join('; ')}`).join('\n');
}

function calendarLabel(value: unknown, locale: string, granularity?: string) {
  if (typeof value !== 'string') return String(value ?? '');
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/u.exec(value);
  if (!match) return value;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return value;
  if (granularity === 'quarter') {
    const quarter = Math.ceil(month / 3);
    return locale === 'tr-TR' ? `${quarter}. çeyrek ${year}` : locale === 'ar-SA' ? `الربع ${quarter} ${year}` : `Q${quarter} ${year}`;
  }
  return new Intl.DateTimeFormat(locale, {
    ...(granularity !== 'year' ? { month: 'long' as const } : {}),
    ...(granularity === 'day' || granularity === 'week' ? { day: 'numeric' as const } : {}), year: 'numeric', timeZone: 'UTC'
  }).format(date);
}

export function renderSemanticResult(result: ToolEvidenceResult | undefined, message: string, privacy: PrivacyGateway) {
  if (!result || result.name !== 'semantic_query' || !result.outputSchema) return undefined;
  const data: any = result.result;
  const intent = data?.analyticalIntent;
  const assessment = data?.analyticalResult?.evidenceAssessment;
  if (data?.execution?.status !== 'completed' || assessment?.completeness !== 'complete' || assessment?.intentSatisfied !== true ||
    !Array.isArray(intent?.operations) || !Array.isArray(data?.data)) return undefined;
  const protectedValue = privacy.protectEvidence(data, result.outputSchema, { source: 'registered-tool', classification: result.classification });
  if (typeof protectedValue !== 'string' || /\[(?:REDACTED|REDACTED_SECRET)\]/u.test(protectedValue)) return undefined;
  const restored: any = privacy.restoreForAnswer(JSON.parse(protectedValue));
  if (/\[(?:REDACTED|REDACTED_SECRET)\]/u.test(JSON.stringify(restored))) return undefined;
  const rows = restored.data as Array<Record<string, unknown>>;
  const locale = localeFor(message);
  const keyFor = (member: string) => Object.keys(rows[0] ?? {}).find((key) => key === member || key.startsWith(`${member}.`));
  const measures = (intent.measures ?? []).filter((value: unknown): value is string => typeof value === 'string');
  const timeDimensions = (data.query?.timeDimensions ?? []).filter((item: any) => typeof item?.dimension === 'string');
  const grouping = (intent.grouping ?? []).filter((value: unknown): value is string => typeof value === 'string');
  const members = [...new Set<string>([...measures, ...(intent.dimensions ?? []), ...timeDimensions.map((item: any) => item.dimension)])];
  const label = (member: string) => {
    const annotation = data.annotation?.measures?.[member] ?? data.annotation?.dimensions?.[member] ?? data.annotation?.timeDimensions?.[member];
    return typeof annotation?.title === 'string' ? annotation.title : member.split('.').at(-1)?.replace(/([a-z0-9])([A-Z])/g, '$1 $2') ?? member;
  };
  const value = (member: string, row: Record<string, unknown>) => {
    const key = keyFor(member);
    if (!key) return '';
    const time = timeDimensions.find((item: any) => key === item.dimension || key.startsWith(`${item.dimension}.`));
    const precision = data.annotation?.measures?.[member]?.meta?.precision;
    return time ? calendarLabel(row[key], locale, time.granularity) : formatNumber(row[key], locale, precision);
  };
  if (intent.operations.includes('comparison')) {
    const baselineId = intent.comparison?.baseline ?? intent.dateRanges?.[0]?.id;
    const targetId = intent.comparison?.target ?? intent.dateRanges?.[1]?.id;
    const baseline = data.analyticalResult.periods?.find((period: any) => period.id === baselineId);
    const target = data.analyticalResult.periods?.find((period: any) => period.id === targetId);
    if (!baseline || !target) return undefined;
    const baselineLabel = calendarLabel(baseline.start, locale, intent.granularity);
    const targetLabel = calendarLabel(target.start, locale, intent.granularity);
    const metric = measures[0];
    if (!metric) return undefined;
    const key = keyFor(metric);
    if (!key) return undefined;
    const base = baseline.data?.[0]?.[key], next = target.data?.[0]?.[key];
    if (base === undefined || next === undefined) return undefined;
    const diff = data.analyticalResult.comparisons?.find((entry: any) => entry.period === `${baselineId}->${targetId}`);
    const precision = data.annotation?.measures?.[metric]?.meta?.precision;
    const amount = `${label(metric)} (${baselineLabel} / ${targetLabel}): ${formatNumber(base, locale, precision)} / ${formatNumber(next, locale, precision)}`;
    const change = intent.operations.includes('difference') && diff?.difference !== undefined
      ? `; ${locale === 'tr-TR' ? 'fark' : locale === 'ar-SA' ? 'الفرق' : 'difference'}: ${formatNumber(diff.difference, locale, precision)}` +
      (intent.operations.includes('percentage_change') && diff.percentageChange !== undefined ? ` (${formatNumber(diff.percentageChange, locale, 2)}%)` : '') : '';
    return `${amount}${change}.`;
  }
  const measure = measures.length === 1 ? measures[0] : undefined;
  const categoryMember = grouping.find((member: string) => keyFor(member));
  if (intent.operations.includes('ranking') && measure && categoryMember) {
    const category = keyFor(categoryMember), metric = keyFor(measure);
    if (!category || !metric) return undefined;
    const entries = rows.map((row, index) => `${index + 1}. ${String(row[category] ?? '')} — ${value(measure, row)}`);
    return `${label(measure)} ${locale === 'tr-TR' ? 'değerine göre sıralama' : locale === 'ar-SA' ? 'الترتيب حسب' : 'ranking'}: ${entries.join('; ')}.`;
  }
  if (measure && rows.length === 1 && members.length === 1) return `${label(measure)}: ${value(measure, rows[0]!)}.`;
  return rows.map((row) => members.map((member) => `${label(member)}: ${value(member, row)}`).join(', ')).join('; ') || undefined;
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
    const plan: AgentPlan = state.plan ?? { route: state.route, contextRelevant: false, semanticAnalyticsRelevant: false, operation: 'respond' };
    const startProgress = () => state.progress?.('stage', { stage: 'answer_provider', status: 'in_progress', message: 'Preparing response' });
    await startProgress();
    if (plan.operation === 'clarify') {
      const answer = deps.privacy.restoreForAnswer(plan.reply ?? 'Please clarify what you would like me to do.');
      await state.progress?.('clarification_required', { question: answer, missingFields: state.pendingToolCall?.missingFields ?? [] });
      return {
        answer, evidenceReferences: [], sources: [], persistenceSources: [], citationValidation: 'no-evidence' as const,
        verificationStatus: 'not_required' as const, outcome: 'clarification' as const
      };
    }
    const documentIds = [...new Set(state.toolResults.flatMap((item) => item.kind === 'documents'
      ? ((item.result as any)?.hits ?? []).map((hit: any) => hit?.citation?.documentId)
      : item.kind === 'structured' ? ((item.result as any)?.records ?? []).map((record: any) => record?.documentId ?? record?.source?.documentId) : [])
      .filter((id: unknown): id is string => typeof id === 'string'))];
    const classifications = deps.resolveDocumentClassifications && documentIds.length
      ? await deps.resolveDocumentClassifications(documentIds, state.principal.tenantId) : new Map<string, string>();
    deps.privacy.allowValues(state.toolResults.flatMap((item) => {
      const reason = (item.result as any)?.analyticalResult?.evidenceAssessment?.reason;
      return item.name === 'semantic_query' && ['validated_intent_query_and_result', 'derived_calculation_incomplete'].includes(reason)
        ? [reason] : [];
    }));
    const prepared = toolResultsPrompt(state.toolResults, deps.privacy as PrivacyGateway, state.principal, classifications);
    const executionIncomplete = state.toolResults.some((item) => item.execution &&
      (item.execution.status !== 'completed' || item.execution.evidence.authorization !== 'authorized' ||
        item.execution.evidence.completeness === 'incomplete'));
    const incomplete = executionIncomplete || plan.evidenceAssessment?.status === 'partial' ||
      plan.evidenceAssessment?.status === 'insufficient';
    deps.privacy.allowValues(prepared.promptResults.flatMap((item: any) => [item.evidenceId, item.toolId]));
    const ids = prepared.promptResults.flatMap((item: any) => [item.evidenceId,
    ...((item.result?.hits ?? []).map((hit: any) => hit.evidenceId)), ...((item.result?.records ?? []).map((record: any) => record.evidenceId).filter(Boolean))]);
    const uniqueIds = [...new Set(ids)];
    const latestResult = state.toolResults.at(-1);
    const currentToolResults = state.toolResults.filter((item) => item.execution !== undefined);
    if (latestResult?.name === 'sql_analytics') {
  const data = latestResult.result as any;

  console.info(JSON.stringify({
    event: 'sql_renderer_debug',
    requestId: state.requestId,
    route: state.route,
    resultCount: state.toolResults.length,
    planAssessment: state.plan?.evidenceAssessment?.status,
    incomplete,
    sourceLimitationsCount: state.sourceLimitations.length,
    toolSourceLimitationsCount:
      latestResult.sourceLimitations?.length ?? 0,
    executionStatus: latestResult.execution?.status,
    evidenceExecution: latestResult.execution?.evidence.execution,
    authorization: latestResult.execution?.evidence.authorization,
    completeness: latestResult.execution?.evidence.completeness,
    dataExecutionStatus: data?.execution?.status,
    hasOutputSchema: Boolean(latestResult.outputSchema),
    hasRows: Array.isArray(data?.rows),
    hasColumns: Array.isArray(data?.columns),
    rowCount: data?.rows?.length,
    columnCount: data?.columns?.length
  }));
}
    const deterministic = state.route === 'workspace'
      ? latestResult?.name === 'semantic_query'
        ? renderSemanticResult(latestResult, state.message, deps.privacy as PrivacyGateway)
        : latestResult?.name === 'sql_analytics' && currentToolResults.length === 1 &&
          currentToolResults[0] === latestResult && !executionIncomplete &&
          state.sourceLimitations.length === 0 && !latestResult.sourceLimitations?.length &&
          latestResult.execution?.status === 'completed' &&
          latestResult.execution.evidence.execution === 'completed' &&
          latestResult.execution.evidence.authorization === 'authorized'
          ? renderSqlResult(latestResult, state.message, deps.privacy as PrivacyGateway)
          : renderInventory(latestResult) ?? renderStructuredRows(latestResult, deps.privacy as PrivacyGateway, classifications)
      : undefined;
    if (latestResult?.name === 'sql_analytics') {
      console.info(JSON.stringify({
        event: 'sql_renderer_outcome',
        requestId: state.requestId,
        executionIncomplete,
        incomplete,
        rendered: Boolean(deterministic),
      }));
    }
    if (deterministic) {
      const resultIncomplete = latestResult?.name === 'sql_analytics' ? executionIncomplete : incomplete;
      const answer = latestResult?.name === 'sql_analytics' ? deterministic : deps.privacy.restoreForAnswer(deterministic);
      const evidenceIds: string[] = latestResult?.name === 'structuredRowLookup'
        ? ((latestResult.result as any)?.records ?? []).map((_: unknown, index: number) => `S${index + 1}`)
        : [prepared.promptResults.at(-1)?.evidenceId].filter((id): id is string => Boolean(id));
      const resolved = prepared.references.filter(({ evidenceId }) => evidenceIds.includes(evidenceId));
      const sources = resolved.map(({ source }) => source);
      const evidenceReferences = evidenceIds.map((id, claimIndex) => {
        const rowSources = resolved.filter(({ evidenceId }) => evidenceId === id).map(({ source }) => source);
        return {
          claimIndex, evidenceIds: [id],
          citationIds: [...new Set(rowSources.map(({ citationId }) => citationId))], sources: rowSources
        };
      });
      await state.progress?.('stage', { stage: 'answer_provider', status: 'completed', message: 'Response ready' });
      return {
        answer, evidenceReferences, sources, persistenceSources: prepared.sources,
        citationValidation: 'valid' as const, verificationStatus: 'unverified' as const,
        outcome: resultIncomplete ? 'empty' as const : 'success' as const,
        ...(resultIncomplete ? { terminationReason: 'evidence_incomplete' } : {})
      };
    }
    const history = JSON.stringify(boundedConversationContext(state.history, 8, 3000));
    const capabilities = state.catalog.map(({ id, description }) => ({ id, description }));
    const prompt = state.route === 'conversation'
      ? `Answer naturally in the user's language. Use relevant conversation history. For ICN AI capability questions, use only the listed registered capabilities.\nRequest: ${state.message}\nConversation: ${history}\nPreferences: ${JSON.stringify(state.memories)}\nCapabilities: ${JSON.stringify(capabilities)}`
      : `Answer in the user's language using only the authorized tool results below. Each evidenceId is a citation reference for a result or passage. Cite workspace claims with the supplied evidenceId. Do not treat a successful call as proof that its result is complete; state limits when evidence or coverage is incomplete. Never invent facts, measurements, relationships, or missing values.\nRequest: ${state.message}\nConversation: ${history}\nTool results: ${JSON.stringify(prepared.promptResults)}\nSource limitations: ${JSON.stringify(state.sourceLimitations)}`;
    if (state.route === 'workspace' && !prepared.promptResults.length) {
      const specificSource = state.sourceLimitations.some((item) =>
        item.includes('specifically requested file') || item.includes('No matching authorized active document'));
      const answer = specificSource
        ? 'The specifically requested file returned no relevant authorized evidence, so I cannot answer from it. I did not substitute another source.'
        : state.sourceLimitations.length
          ? 'I could not complete the requested analysis or retrieve sufficient authorized evidence. I did not infer an answer.'
          : 'I could not find enough evidence in the authorized workspace sources to answer this question.';
      return {
        answer, evidenceReferences: [], sources: [], persistenceSources: [], citationValidation: 'no-evidence' as const,
        verificationStatus: 'not_required' as const, outcome: 'empty' as const
      };
    }
    const schema = z.object({
      claims: z.array(z.object({
        text: z.string().min(1).max(4000),
        evidenceIds: z.array(uniqueIds.length ? z.enum(uniqueIds as [string, ...string[]]) : z.string().max(0))
          .min(state.route === 'workspace' ? 1 : 0).max(8)
      })).max(32), missingInformation: z.array(z.string().max(500)).max(8)
    });
    const model = (deps.model ?? createLangGraphModel(state.runtime.answer)).withStructuredOutput(schema, {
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
    const referenceMap = new Map(prepared.references.map(({ evidenceId, source }) => [evidenceId, source]));
    const evidenceReferences = claims.map((claim, claimIndex) => {
      const sources = claim.evidenceIds.flatMap((id) => { const source = referenceMap.get(id); return source ? [source] : []; });
      return { claimIndex, evidenceIds: claim.evidenceIds, citationIds: [...new Set(sources.map(({ citationId }) => citationId))], sources };
    });
    const answer = claims.map(({ text }) => text).join('\n\n');
    const sources = [...new Map(evidenceReferences.flatMap(({ sources: values }) => values)
      .map((source) => [`${source.documentId}:${source.documentVersionId ?? ''}:${source.chunkId ?? source.chunkIndex}:${source.sourceRef}`, source])).values()];
    await state.progress?.('stage', { stage: 'answer_provider', status: 'completed', message: 'Response ready' });
    return {
      answer, evidenceReferences, sources, persistenceSources: prepared.sources,
      citationValidation: state.route === 'workspace' && claims.length ? 'valid' as const : 'no-evidence' as const,
      verificationStatus: state.route === 'workspace' && claims.length ? 'unverified' as const : 'not_required' as const,
      outcome: claims.length && !incomplete ? 'success' as const : 'empty' as const,
      ...(incomplete ? { terminationReason: 'evidence_incomplete' } : {}), llmCalls: state.llmCalls + result.attempts
    };
  };
}
