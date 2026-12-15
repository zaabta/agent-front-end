import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderCompleteRows } from '../src/agent/semantic/result-renderer.js';
const raw = { resultScope: 'requested_top_n', orderedTopNEligible: true, hasOrdering: true, limitReached: true, rowCount: 2, rows: [{ label: 'A' }, { label: 'B' }], columns: [{ name: 'label' }] };
const input = { raw, protectedResult: { rows: [{ label: 'A' }, { label: 'B' }] }, fields: ['label'], authorized: true, allowIntentionalTopN: true, restore: (value: unknown) => value };
test('authorized intentional ranking renders all returned rows', () => assert.equal(renderCompleteRows(input), '| label |\n| --- |\n| A |\n| B |'));
test('ranking requires explicit permission and ordering evidence', () => {
  assert.equal(renderCompleteRows({ ...input, allowIntentionalTopN: false }), undefined);
  assert.equal(renderCompleteRows({ ...input, raw: { ...raw, orderedTopNEligible: false } }), undefined);
  assert.equal(renderCompleteRows({ ...input, raw: { ...raw, hasOrdering: false } }), undefined);
});
test('ranking does not bypass privacy or coverage checks', () => {
  assert.equal(renderCompleteRows({ ...input, authorized: false }), undefined);
  assert.equal(renderCompleteRows({ ...input, raw: { ...raw, contextTruncated: true } }), undefined);
  assert.equal(renderCompleteRows({ ...input, raw: { ...raw, resultScope: 'all_matching' } }), undefined);
  assert.equal(renderCompleteRows({ ...input, restore: () => '⟦VALUE:NUMBER:opaque⟧' }), undefined);
});
