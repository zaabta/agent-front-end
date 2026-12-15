import { createHmac, randomBytes, randomUUID } from 'node:crypto';

// Process-local secret: fingerprints cannot be compared across restarts or used
// as a public hash oracle for low-entropy filter values.
const key = randomBytes(32);
export type SqlExecutionShape = {
  predicateCount: number;
  parameterCount: number;
  grouped: boolean;
  distinct: boolean;
  ordering: boolean;
  offsetPresent: boolean;
  nestedSelectCount: number;
};
export function describeExecutionShape(root: unknown, parameterCount: number): SqlExecutionShape {
  let predicateCount = 0, nestedSelectCount = 0;
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    for (const [name, child] of Object.entries(value)) {
      if (name === 'SelectStmt') nestedSelectCount++;
      if (['whereClause', 'havingClause', 'quals', 'agg_filter'].includes(name) && child) predicateCount++;
      walk(child);
    }
  };
  walk(root);
  const select = (root as { SelectStmt?: Record<string, unknown> })?.SelectStmt ?? {};
  return { predicateCount, parameterCount, grouped: Array.isArray(select.groupClause) && select.groupClause.length > 0,
    distinct: Array.isArray(select.distinctClause) && select.distinctClause.length > 0,
    ordering: Array.isArray(select.sortClause) && select.sortClause.length > 0,
    offsetPresent: select.limitOffset != null, nestedSelectCount: Math.max(0, nestedSelectCount - 1) };
}
export function completedSqlProvenance(input: {
  sql: string; parameters: readonly (string | null)[]; limit: number;
  shape: SqlExecutionShape; rowCount: number; snapshot?: string;
}) {
  return {
    version: 1 as const, source: 'sql_analytics' as const, executionId: randomUUID(),
    executedAt: new Date().toISOString(), executionStatus: 'completed' as const,
    fingerprint: createHmac('sha256', key).update(JSON.stringify([input.sql, input.parameters])).digest('hex'),
    // Diagnostic visibility fingerprint only: matching MVCC snapshots do not
    // establish a durable data version (e.g. non-MVCC sources or volatile views).
    ...(typeof input.snapshot === 'string' && /^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(input.snapshot)
      ? { snapshotFingerprint: createHmac('sha256', key).update(JSON.stringify(['pg-mvcc-v1', input.snapshot])).digest('hex') }
      : {}),
    shape: input.shape, appliedLimit: input.limit, returnedRows: input.rowCount,
    limitReached: input.rowCount >= input.limit,
    // Execution facts alone do not prove semantic equivalence to user intent.
    scopeVerification: 'not_assessed' as const,
  };
}
