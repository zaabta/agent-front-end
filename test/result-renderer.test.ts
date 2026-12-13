import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCompleteRows } from '../src/agent/semantic/result-renderer.js';
const fixture = () => {
  const rows = Array.from({length: 40}, (_, i) => ({ name: `D${i}`, hours: '225' }));
  return { raw: { rows, rowCount: 40, columns: [{name:'name'}, {name:'hours'}], resultScope:'all_matching', limitReached:false },
    protectedResult: { rows }, fields: ['name','hours'], authorized:true, restore: (v: unknown) => v };
};
test('renders all 40 rows including ties', () => assert.equal(renderCompleteRows(fixture())?.split('\n').length, 42));
test('rejects incomplete or unauthorized results', () => {
  const f = fixture(); assert.equal(renderCompleteRows({...f, authorized:false}), undefined);
  f.raw.rowCount = 41; assert.equal(renderCompleteRows(f), undefined);
});
test('renders protected data only and respects redaction', () => {
  const f = fixture(); f.protectedResult = {rows: f.raw.rows.map(r => ({...r, hours:'[REDACTED]'}))};
  const answer = renderCompleteRows(f)!; assert.match(answer, /REDACTED/); assert.doesNotMatch(answer, /225/);
});
test('rejects unknown fields and unresolved references', () => {
  const f = fixture(); assert.equal(renderCompleteRows({...f, fields:['unknown']}), undefined);
  assert.equal(renderCompleteRows({...f, restore: () => 'ICNCELL_T1_1_1_END'}), undefined);
});
