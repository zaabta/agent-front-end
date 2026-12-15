import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLocalScalar } from '../src/agent/semantic/result-renderer.js';
test('scalar rendering preserves precision and rejects unresolved values', () => {
  assert.equal(renderLocalScalar('avg', '9419.6875'), '**AVG:** 9419.6875');
  assert.equal(renderLocalScalar('percentage', '0.99'), '**Δ%:** 0.99%');
  assert.equal(renderLocalScalar('sum', '[REDACTED]'), undefined);
  assert.equal(renderLocalScalar('sum', '⟦VALUE:NUMBER:unknown⟧'), undefined);
  assert.equal(renderLocalScalar('unknown', '10'), undefined);
});
