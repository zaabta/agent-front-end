import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLocalMeasure } from '../src/agent/semantic/local-measure-gate.js';
const principal = { tenantId: 'tenant', userId: 'user' };
const plan = { operation: 'respond', localMeasure: { evidenceId: 'T1', kind: 'difference' as const, from: 'a', to: 'b', rowIndex: 0 }, evidenceAssessment: { status: 'sufficient', evidenceIds: ['T1'] } };
const fixture = () => ({ route: 'workspace', principal, toolResults: [{ name: 'sql_analytics', scope: { ...principal }, execution: { status: 'completed', evidence: { authorization: 'authorized', completeness: 'complete' } }, result: { resultScope: 'all_matching', limitReached: false, rowCount: 1, rows: [{ a: '100', b: '125' }], columns: ['a','b'].map(name => ({ name, type: 'number', classification: 'AGGREGATE' })) } }] });
const policy = { authorizeLocalDerivation: () => true, protectDerivedMeasure: (n: number) => { assert.equal(n, 25); return 'protected'; } };
test('authorized raw operands produce only protected output', () => assert.deepEqual(evaluateLocalMeasure(fixture(), plan, 1, policy), { status: 'ok', kind: 'difference', value: 'protected' }));
test('missing planner selection is diagnosed', () => assert.deepEqual(evaluateLocalMeasure(fixture(), { ...plan, localMeasure: undefined }, 1, policy), { status: 'skipped', reason: 'not_selected' }));
test('cached evidence without execution is rejected', () => { const s = fixture(); const { execution, ...cached } = s.toolResults[0]; assert.deepEqual(evaluateLocalMeasure({ ...s, toolResults: [cached] }, plan, 1, policy), { status: 'skipped', reason: 'missing_execution' }); });
test('policy denial never protects a computed result', () => assert.deepEqual(evaluateLocalMeasure(fixture(), plan, 1, { authorizeLocalDerivation: () => false, protectDerivedMeasure: () => { throw Error('unexpected'); } }), { status: 'skipped', reason: 'local_policy_field_denied' }));
test('cross tenant and incomplete evidence fail closed', () => { const s = fixture(); s.toolResults[0].scope.tenantId = 'other'; assert.deepEqual(evaluateLocalMeasure(s, plan, 1, policy), { status: 'skipped', reason: 'scope' }); const t = fixture(); t.toolResults[0].result.limitReached = true; assert.deepEqual(evaluateLocalMeasure(t, plan, 1, policy), { status: 'skipped', reason: 'coverage' }); });
test('output denial does not expose raw result', () => assert.deepEqual(evaluateLocalMeasure(fixture(), plan, 1, { ...policy, protectDerivedMeasure: () => undefined }), { status: 'skipped', reason: 'local_policy_output_denied' }));
test('scalar aggregation uses every authorized row and protects output', () => {
  const s = fixture();
  s.toolResults[0].result.rows.push({ a: '200', b: '250' });
  s.toolResults[0].result.rowCount = 2;
  const p = { ...plan, localMeasure: { evidenceId: 'T1', kind: 'sum' as const, field: 'a' } };
  assert.deepEqual(evaluateLocalMeasure(s, p, 1, {
    authorizeLocalDerivation: (fields, path) => { assert.deepEqual(fields, ['rows[0].a', 'rows[1].a']); assert.equal(path, 'derived.sum.a'); return true; },
    protectDerivedMeasure: n => { assert.equal(n, 300); return 'protected'; },
  }), { status: 'ok', kind: 'sum', value: 'protected' });
});

test('diagnostic strings never authorize computation', () => {
  for (const reason of ['local_policy_term_match', 'local_policy_field_denied', 'local_policy_output_denied', 'local_policy_invalid_path'] as const) {
    assert.deepEqual(evaluateLocalMeasure(fixture(), plan, 1, {
      authorizeLocalDerivation: () => reason,
      protectDerivedMeasure: () => { throw Error('unexpected'); },
    }), { status: 'skipped', reason });
  }
});
test('cross-user evidence is rejected before policy evaluation', () => {
  const s = fixture();
  s.toolResults[0].scope.userId = 'other';
  assert.deepEqual(evaluateLocalMeasure(s, plan, 1, {
    authorizeLocalDerivation: () => { throw Error('unexpected'); },
    protectDerivedMeasure: () => { throw Error('unexpected'); },
  }), { status: 'skipped', reason: 'scope' });
});

test('count and distinct count use authorized complete projected values', () => {
  const s = fixture();
  s.toolResults[0].result.columns = [{name:'a',type:'string',classification:'INTERNAL'}];
  s.toolResults[0].result.rows = [{a:'A',b:'0'},{a:'A',b:'0'},{a:'B',b:'0'}];
  s.toolResults[0].result.rowCount = 3;
  for (const [kind,expected] of [['count',3],['distinct_count',2]] as const) {
    const p = {...plan,localMeasure:{evidenceId:'T1',kind,field:'a'}};
    assert.deepEqual(evaluateLocalMeasure(s,p,1,{
      authorizeLocalDerivation: (fields,path,values) => {assert.equal(fields.length,3);assert.equal(path,`derived.${kind}.a`);assert.deepEqual(values,['A','A','B']);return true;},
      protectDerivedMeasure: n => {assert.equal(n,expected);return 'protected';},
    }),{status:'ok',kind,value:'protected'});
  }
});
