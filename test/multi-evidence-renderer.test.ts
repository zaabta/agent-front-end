import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMultiEvidence } from '../src/agent/semantic/multi-evidence-renderer.js';
const principal = { tenantId: 't', userId: 'u' };
function fixture() {
  const entries = ['a', 'b'].map((id, i) => ({ name: 'sql_analytics', scope: principal,
    execution: { status: 'completed', evidence: { authorization: 'authorized', completeness: 'complete' } },
    result: { rows: Array.from({length: 40}, (_, n) => ({ period: i, amount: n })), rowCount: 40,
      columns: [{name:'period'}, {name:'amount'}], resultScope:'all_matching', limitReached:false,
      provenance: { fingerprint: id.repeat(64), returnedRows:40, shape:{offsetPresent:false} } } }));
  return { entries, protectedResults: entries.map(e => ({toolId:e.name,result:e.result})),
    evidenceIds:['T1','T2'], fields:['period','amount'], principal, restore:(v:unknown)=>v };
}
test('renders all 80 rows without collapsing evidence boundaries', () => {
  const result = renderMultiEvidence(fixture()); assert.equal(result?.rows,80); assert.match(result!.answer,/\*\*T2\*\*/);
});
test('rejects duplicate execution fingerprints', () => {
  const f=fixture(); f.entries[1].result.provenance.fingerprint=f.entries[0].result.provenance.fingerprint;
  assert.equal(renderMultiEvidence(f),undefined);
});
test('rejects truncated and unauthorized evidence', () => {
  const f=fixture(); f.entries[1].result.limitReached=true; assert.equal(renderMultiEvidence(f),undefined);
  const g=fixture(); g.entries[1].scope={tenantId:'other',userId:'u'}; assert.equal(renderMultiEvidence(g),undefined);
});
test('rejects missing selection and unresolved protected values', () => {
  const f=fixture(); f.evidenceIds=['T1']; assert.equal(renderMultiEvidence(f),undefined);
  assert.equal(renderMultiEvidence({...fixture(),restore:()=> '⟦VALUE:NUMBER:x⟧'}),undefined);
});
