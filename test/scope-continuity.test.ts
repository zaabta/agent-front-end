import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopeContinuity, type SemanticScope } from '../src/agent/semantic/scope-continuity.js';
const previous: SemanticScope = { relation: 'new', constraints: [{dimension:'month',value:'11'},{dimension:'year',value:'2026'}], removedDimensions: [] };
test('removing year preserves month', () => {
  assert.equal(scopeContinuity(previous,{relation:'change',constraints:[previous.constraints[0]],removedDimensions:['year']}),undefined);
  assert.equal(scopeContinuity(previous,{relation:'change',constraints:[],removedDimensions:['year']}),'undeclared_scope_removal');
});
test('override must be declared', () => {
  const next: SemanticScope = {...previous,relation:'change',constraints:[{dimension:'month',value:'10'},previous.constraints[1]]};
  assert.equal(scopeContinuity(previous,next),'undeclared_scope_change');
  assert.equal(scopeContinuity(previous,{...next,changedDimensions:['month']}),undefined);
});
