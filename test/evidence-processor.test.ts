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
