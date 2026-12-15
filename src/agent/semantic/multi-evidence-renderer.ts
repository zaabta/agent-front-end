import { renderCompleteRows, type Presentation } from './result-renderer.js';

type Entry = { name: string; result: unknown; scope?: { tenantId: string; userId: string }; execution?: { status: string; evidence: { authorization: string; completeness: string } } };
type Protected = { toolId: string; result: unknown } | undefined;

// Preserve each result's boundary: equal schemas do not prove disjoint populations.
export function renderMultiEvidence(input: {
  entries: readonly Entry[]; protectedResults: readonly Protected[];
  presentation?: Presentation; evidenceIds: readonly string[]; fields: readonly string[];
  principal: { tenantId: string; userId: string }; restore: (value: unknown) => unknown;
}): { answer: string; rows: number } | undefined {
  const { entries, protectedResults, evidenceIds, fields, principal, restore } = input;
  if (entries.length < 2 || entries.length > 5 || entries.length !== protectedResults.length ||
      evidenceIds.length !== entries.length || new Set(evidenceIds).size !== entries.length ||
      !entries.every((_, i) => evidenceIds.includes(`T${i + 1}`))) return undefined;
  const fingerprints = new Set<string>();
  const sections: string[] = [];
  let rows = 0;
  for (const [i, entry] of entries.entries()) {
    const raw = entry.result as any;
    const item = protectedResults[i];
    const fingerprint = raw?.provenance?.fingerprint;
    if (entry.name !== 'sql_analytics' || item?.toolId !== 'sql_analytics' ||
        entry.scope?.tenantId !== principal.tenantId || entry.scope?.userId !== principal.userId ||
        entry.execution?.status !== 'completed' || entry.execution.evidence.authorization !== 'authorized' ||
        entry.execution.evidence.completeness !== 'complete' || typeof fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(fingerprint) || fingerprints.has(fingerprint) ||
        raw.provenance.returnedRows !== raw.rowCount || raw.provenance.shape?.offsetPresent !== false) return undefined;
    fingerprints.add(fingerprint);
    const table = renderCompleteRows({ raw, protectedResult: item.result, fields, presentation: input.presentation, authorized: true, restore });
    if (table === undefined) return undefined;
    rows += raw.rowCount;
    sections.push(`**T${i + 1}**\n\n${table}`);
  }
  const answer = sections.join('\n\n');
  return answer.length <= 100_000 ? { answer, rows } : undefined;
}
