import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processEvidence } from '../src/agent/semantic/evidence-processor.js';
const input = { complete: true, rows: [{ team: 'a', score: '25', before: 100 }, { team: 'b', score: '25', before: 50 }, { team: 'a', score: '10', before: 0 }] };
test('extrema preserve ties', () => {
  assert.deepEqual(processEvidence(input,{kind:'max',field:'score'}),{status:'ok',complete:true,value:25,rowIndices:[0,1]});
  assert.deepEqual(processEvidence(input,{kind:'min',field:'score'}),{status:'ok',complete:true,value:10,rowIndices:[2]});
  assert.deepEqual(processEvidence(input,{kind:'ties',field:'score',rowIndex:1}),{status:'ok',complete:true,rowIndices:[0,1]});
});
test('ranking is stable and bounded',()=>{
  assert.deepEqual(processEvidence(input,{kind:'top',field:'score',limit:2}),{status:'ok',complete:true,rowIndices:[0,1]});
  assert.deepEqual(processEvidence(input,{kind:'bottom',field:'score',limit:2}),{status:'ok',complete:true,rowIndices:[2,0]});
});
test('aggregations and grouping',()=>{
  for(const [kind,value] of [['sum',60],['avg',20]] as const) assert.deepEqual(processEvidence(input,{kind,field:'score'}),{status:'ok',complete:true,value});
  assert.deepEqual(processEvidence(input,{kind:'count'}),{status:'ok',complete:true,value:3});
  assert.deepEqual(processEvidence(input,{kind:'group',field:'team',measure:'score'}),{status:'ok',complete:true,groups:[{rowIndices:[0,2],sum:35},{rowIndices:[1],sum:25}]});
});
test('comparison and zero baseline',()=>{
  assert.deepEqual(processEvidence(input,{kind:'difference',from:'before',to:'score',rowIndex:0}),{status:'ok',complete:true,value:-75});
  assert.deepEqual(processEvidence(input,{kind:'percentage',from:'before',to:'score',rowIndex:0}),{status:'ok',complete:true,value:-75});
  assert.deepEqual(processEvidence(input,{kind:'percentage',from:'before',to:'score',rowIndex:2}),{status:'unavailable',reason:'zero_baseline'});
});
test('reject incomplete and missing or protected values',()=>{
  assert.deepEqual(processEvidence({...input,complete:false},{kind:'max',field:'score'}),{status:'unavailable',reason:'incomplete'});
  assert.deepEqual(processEvidence({...input,complete:false},{kind:'coverage'}),{status:'ok',complete:false,rowCount:3});
  for(const score of [null,undefined,'ICNCELL_T1_1_1_END','[REDACTED]',Infinity,'',true]) assert.deepEqual(processEvidence({complete:true,rows:[{score}]},{kind:'sum',field:'score'}),{status:'unavailable',reason:'missing_value'});
});

test('decimal accumulation avoids binary addition drift', () => {
  const rows = [{ x: 0.1 }, { x: '0.2' }, { x: 0.3 }];
  assert.deepEqual(processEvidence({complete:true,rows},{kind:'sum',field:'x'}),{status:'ok',complete:true,value:0.6});
  assert.deepEqual(processEvidence({complete:true,rows},{kind:'avg',field:'x'}),{status:'ok',complete:true,value:0.2});
  assert.deepEqual(processEvidence({complete:true,rows:[{a:0.1,b:0.3}]},{kind:'difference',from:'a',to:'b',rowIndex:0}),{status:'ok',complete:true,value:0.2});
});

test('distinct count excludes null and preserves exact string equality', () => {
  assert.deepEqual(processEvidence({complete:true,rows:[{x:'A'},{x:'A'},{x:'a'},{x:null}]},{kind:'distinct_count',field:'x'}),{status:'ok',complete:true,value:2});
  for (const x of [undefined, 1, '[REDACTED]', '⟦VALUE:STRING:fake⟧']) assert.equal(processEvidence({complete:true,rows:[{x}]},{kind:'distinct_count',field:'x'}).status,'unavailable');
  assert.equal(processEvidence({complete:false,rows:[]},{kind:'distinct_count',field:'x'}).status,'unavailable');
});

test('tabular ranking, extrema ties, numeric filtering and decimal grouping', () => {
  const input = { complete: true, rows: [{k:'a',n:0.1},{k:'a',n:0.2},{k:'b',n:0.2}] };
  assert.deepEqual(processEvidence(input,{kind:'ranking',field:'n',direction:'desc'}),{status:'ok',complete:true,rowIndices:[1,2,0]});
  assert.deepEqual(processEvidence(input,{kind:'extreme_ties',field:'n',direction:'desc'}),{status:'ok',complete:true,rowIndices:[1,2]});
  assert.deepEqual(processEvidence(input,{kind:'filter',field:'n',comparator:'gt',threshold:0.1}),{status:'ok',complete:true,rowIndices:[1,2]});
  assert.deepEqual(processEvidence(input,{kind:'group',field:'k',measure:'n'}),{status:'ok',complete:true,groups:[{rowIndices:[0,1],sum:0.3},{rowIndices:[2],sum:0.2}]});
});
