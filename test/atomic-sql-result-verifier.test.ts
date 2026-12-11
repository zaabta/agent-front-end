import assert from 'node:assert/strict';
import test from 'node:test';
import type { AtomicSqlSemanticContract } from '../src/agent/semantic/atomic-sql-semantic-contract.js';
import { verifyAtomicSqlResult } from '../src/agent/semantic/atomic-sql-result-verifier.js';

function contract(overrides: Partial<AtomicSqlSemanticContract['result']> = {}): AtomicSqlSemanticContract {
  return {
    intentEvidence: 'model_proposed', measures: [], operations: [], dimensions: [], filters: [], periods: [], ordering: [],
    result: {
      cardinality: 'grouped', groupKeys: ['department'], requiredOutputs: [
        { name: 'department', type: 'string', nullable: false }, { name: 'hours', type: 'number', nullable: true },
      ], emptyRows: 'valid', periodOutputs: [], limit: { rows: 20, intent: 'bounded' }, ...overrides,
    },
  };
}
const columns = [{ name: 'department', type: 'string' }, { name: 'hours', type: 'number' }] as const;

test('validates rows against declared outputs, nullability and expected group identity', () => {
  const plan = contract();
  assert.equal(verifyAtomicSqlResult(plan, columns, [
    { department: 'Operations', hours: '12.5' }, { department: 'Engineering', hours: null },
  ], 20).contractSatisfied, true);
  assert.throws(() => verifyAtomicSqlResult(plan, columns, [
    { department: 'Operations', hours: '12.5' }, { department: 'Operations', hours: '14' },
  ], 20), { message: 'SQL_RESULT_DUPLICATE_GROUP' });
});

test('allows duplicate projected rows when the contract declares no group identity', () => {
  const plan = contract({ cardinality: 'rows', groupKeys: [] });
  assert.equal(verifyAtomicSqlResult(plan, columns, [
    { department: 'Operations', hours: '12' }, { department: 'Operations', hours: '12' },
  ], 20).status, 'valid');
});

test('distinguishes intentional scalar and top-N limits from bounded truncation', () => {
  const scalar = contract({ cardinality: 'scalar', groupKeys: [], limit: { rows: 1, intent: 'scalar' } });
  assert.equal(verifyAtomicSqlResult(scalar, columns, [{ department: 'All', hours: '12' }], 1).possibleTruncation, false);
  const topN: AtomicSqlSemanticContract = { ...contract({ cardinality: 'top_n', groupKeys: ['department'],
    requiredOutputs: [...contract().result.requiredOutputs, { name: 'rank', type: 'integer', nullable: false }],
    limit: { rows: 2, intent: 'top_n' } }),
    operations: [{ kind: 'ranking', measureOutput: 'hours', rankOutput: 'rank', direction: 'desc', count: 2 }],
  };
  const rankedColumns = [...columns, { name: 'rank', type: 'integer' }];
  assert.equal(verifyAtomicSqlResult(topN, rankedColumns, [
    { department: 'A', hours: '12', rank: 1 }, { department: 'B', hours: '11', rank: 2 },
  ], 2).possibleTruncation, false);
  assert.equal(verifyAtomicSqlResult(topN, rankedColumns, [
    { department: 'A', hours: '12', rank: 1 }, { department: 'B', hours: '11', rank: 2 },
  ], 2).completeness, 'complete');
  assert.throws(() => verifyAtomicSqlResult(topN, rankedColumns, [
    { department: 'A', hours: '12', rank: 2 }, { department: 'B', hours: '11', rank: 1 },
  ], 2), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
  assert.equal(verifyAtomicSqlResult(contract(), columns, Array.from({ length: 20 }, (_, index) => ({
    department: `Department ${index}`, hours: String(index),
  })), 20).possibleTruncation, true);
});

test('assesses empty and null cells using the contract and does not claim intent verification', () => {
  const scalar = contract({ cardinality: 'scalar', groupKeys: [], limit: { rows: 1, intent: 'scalar' } });
  assert.equal(verifyAtomicSqlResult(scalar, columns, [], 1).completeness, 'complete');
  const noEmpty = contract({ emptyRows: 'invalid' });
  assert.throws(() => verifyAtomicSqlResult(noEmpty, columns, [], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
  const required = contract({ requiredOutputs: [
    { name: 'department', type: 'string', nullable: false }, { name: 'hours', type: 'number', nullable: false },
  ] });
  assert.throws(() => verifyAtomicSqlResult(required, columns, [{ department: 'A', hours: null }], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
  assert.equal(verifyAtomicSqlResult(scalar, columns, [{ department: 'All', hours: '12' }], 1).answerVerification, 'unverified');
});

test('checks period output coverage by declared output mapping while honoring nullable values', () => {
  const mapped = contract({ periodOutputs: [{ periodId: 'baseline', output: 'hours' }] });
  const result = verifyAtomicSqlResult(mapped, columns, [{ department: 'Operations', hours: null }], 20);
  assert.equal(result.periodCoverage, 'complete');
  assert.equal(result.completeness, 'not_assessed');
  assert.throws(() => verifyAtomicSqlResult(contract({
    periodOutputs: [{ periodId: 'baseline', output: 'missing' }],
  }), columns, [{ department: 'Operations', hours: '12' }], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
});

test('rejects missing or extra cells, invalid numeric values and unknown output types', () => {
  const plan = contract();
  assert.throws(() => verifyAtomicSqlResult(plan, columns, [{ department: 'Operations' }], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
  assert.throws(() => verifyAtomicSqlResult(plan, columns, [{ department: 'Operations', hours: '0xFF' }], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
  assert.throws(() => verifyAtomicSqlResult(contract({ requiredOutputs: [
    { name: 'department', type: 'string', nullable: false }, { name: 'hours', type: 'number', nullable: true },
  ] }), [{ name: 'department', type: 'string' }, { name: 'hours', type: 'mystery' }], [], 20), { message: 'SQL_RESULT_VERIFICATION_FAILED' });
});
