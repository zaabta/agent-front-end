export type SemanticScope = {
  relation: 'new' | 'inherit' | 'change';
  constraints: { dimension: string; value: string }[];
  removedDimensions: string[];
  changedDimensions?: string[];
};
const key = (value: string) => value.trim().toLowerCase();
export function scopeContinuity(previous: SemanticScope | undefined, next: SemanticScope): string | undefined {
  if (!previous || next.relation === 'new') return undefined;
  const before = new Map(previous.constraints.map(c => [key(c.dimension), c.value]));
  const after = new Map(next.constraints.map(c => [key(c.dimension), c.value]));
  const removed = new Set(next.removedDimensions.map(key));
  const changed = new Set((next.changedDimensions ?? []).map(key));
  if (next.relation === 'inherit' && (removed.size || changed.size)) return 'inherit_has_changes';
  for (const [dimension, value] of before) {
    if (!after.has(dimension) && !removed.has(dimension)) return 'undeclared_scope_removal';
    if (after.has(dimension) && after.get(dimension) !== value && !changed.has(dimension)) return 'undeclared_scope_change';
  }
  for (const dimension of after.keys()) {
    if (!before.has(dimension) && !changed.has(dimension)) return 'undeclared_scope_addition';
  }
  if ([...removed].some(d => !before.has(d) || after.has(d) || changed.has(d))) return 'invalid_scope_removal';
  if ([...changed].some(d => !after.has(d) || before.get(d) === after.get(d))) return 'invalid_scope_change';
  return undefined;
}
