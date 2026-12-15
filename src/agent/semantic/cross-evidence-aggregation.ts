import { processEvidence, type EvidenceRow, type EvidenceOutput } from './evidence-processor.js';

// Internal contract only: must be issued by a trusted backend verifier, never
// inferred from model-selected aliases or accepted from a client/tool payload.
export type VerifiedPartition = {
  executionId: string;
  tenantId: string;
  userId: string;
  populationId: string;
  snapshotId: string;
  measureId: string;
  grainId: string;
  partitionDimensionId: string;
  partitionValues: readonly string[];
  additive: true;
  complete: true;
  rows: readonly EvidenceRow[];
  measureField: string;
  groupField?: string;
};
export type CrossOperation = { kind: 'sum' } | { kind: 'group' };
export function aggregateVerifiedPartitions(input: {
  partitions: readonly VerifiedPartition[];
  principal: { tenantId: string; userId: string };
  operation: CrossOperation;
  // Revalidate each partition and authorize original cells under current policy.
  verifyAndAuthorize: (partition: VerifiedPartition) => boolean;
}): EvidenceOutput {
  const fail = (): EvidenceOutput => ({ status: 'unavailable', reason: 'invalid_input' });
  const { partitions, principal, operation, verifyAndAuthorize } = input;
  if (partitions.length < 2 || partitions.length > 5) return fail();
  const first = partitions[0];
  const keys = new Set<string>(), executions = new Set<string>();
  const rows: EvidenceRow[] = [];
  for (const p of partitions) {
    if (!p.executionId || executions.has(p.executionId) || p.tenantId !== principal.tenantId || p.userId !== principal.userId ||
        p.complete !== true || p.additive !== true || !p.populationId || !p.snapshotId || !p.measureId || !p.grainId || !p.partitionDimensionId ||
        p.populationId !== first.populationId || p.snapshotId !== first.snapshotId || p.measureId !== first.measureId || p.grainId !== first.grainId ||
        p.partitionDimensionId !== first.partitionDimensionId || !p.partitionValues.length || !p.measureField ||
        (operation.kind === 'group' && (!p.groupField || p.groupField === p.measureField)) || !verifyAndAuthorize(p)) return fail();
    executions.add(p.executionId);
    for (const key of p.partitionValues) {
      if (typeof key !== 'string' || !key || keys.has(key)) return fail();
      keys.add(key);
    }
    if (!Array.isArray(p.rows) || rows.length + p.rows.length > 10000) return fail();
    for (const row of p.rows) {
      if (!row || !Object.hasOwn(row, p.measureField) || (operation.kind === 'group' && !Object.hasOwn(row, p.groupField!))) return fail();
      rows.push({ measure: row[p.measureField], ...(operation.kind === 'group' ? { group: row[p.groupField!] } : {}) });
    }
  }
  // Output is internal. Caller must protect derived values and restore labels
  // using original source-row paths; rowIndices refer to concatenation order.
  return processEvidence({ rows, complete: true }, operation.kind === 'sum' ? { kind: 'sum', field: 'measure' } : { kind: 'group', field: 'group', measure: 'measure' });
}
