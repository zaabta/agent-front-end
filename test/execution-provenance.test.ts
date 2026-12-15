import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completedSqlProvenance, describeExecutionShape } from '../src/agent/semantic/execution-provenance.js';

test('execution fingerprint binds exact SQL and parameter values without exposing them', () => {
  const input = { sql: 'SELECT private_column WHERE private_column = $1', parameters: ['private-value'], limit: 5,
    shape: describeExecutionShape({ SelectStmt: { whereClause: { ParamRef: { number: 1 } } } }, 1), rowCount: 5 };
  const a = completedSqlProvenance(input), b = completedSqlProvenance(input);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.executionId, b.executionId);
  assert.notEqual(a.fingerprint, completedSqlProvenance({ ...input, parameters: ['different'] }).fingerprint);
  assert.notEqual(a.fingerprint, completedSqlProvenance({ ...input, sql: input.sql + ' ' }).fingerprint);
  assert.equal(a.limitReached, true);
  assert.equal(a.scopeVerification, 'not_assessed');
  assert.doesNotMatch(JSON.stringify(a), /private-value|private_column/);
});
test('shape records nested predicates without claiming semantic scope', () => {
  const shape = describeExecutionShape({ SelectStmt: { whereClause: {}, groupClause: [{}], sortClause: [{}],
    fromClause: [{ RangeSubselect: { subquery: { SelectStmt: { havingClause: {} } } } }] } }, 2);
  assert.equal(shape.predicateCount, 2);
  assert.equal(shape.nestedSelectCount, 1);
  assert.equal(shape.grouped, true);
  assert.equal(shape.ordering, true);
  assert.equal(shape.parameterCount, 2);
});
