import type { AtomicSqlSemanticContract } from './atomic-sql-semantic-contract.js';

export type AtomicSqlResultColumn = { name: string; type: string };
export type AtomicSqlResultVerification = {
  status: 'valid';
  contractSatisfied: true;
  completeness: 'complete' | 'incomplete' | 'not_assessed';
  periodCoverage: 'complete' | 'missing' | 'not_assessed';
  answerVerification: 'unverified';
  empty: boolean;
  possibleTruncation: boolean;
  rowLimit: number;
};

const failure = () => { throw new Error('SQL_RESULT_VERIFICATION_FAILED'); };

/** Checks materialized rows against output types, nullability and the declared group identity. */
export function verifyAtomicSqlResult(
  contract: AtomicSqlSemanticContract,
  columns: readonly AtomicSqlResultColumn[],
  rows: readonly Record<string, unknown>[],
  actualLimit: number,
): AtomicSqlResultVerification {
  if (!columns.length || new Set(columns.map(({ name }) => name)).size !== columns.length ||
    !Number.isInteger(actualLimit) || actualLimit < 1 || actualLimit > 100) failure();
  const outputs = contract.result.requiredOutputs;
  const names = columns.map(({ name }) => name);
  if (contract.result.periodOutputs.some(({ output }) => !names.includes(output))) failure();
  if (outputs.length !== columns.length || outputs.some((output, index) => output.name !== names[index] ||
    (output.type === 'number' ? !['number', 'integer'].includes(columns[index]!.type) :
      output.type === 'date' ? columns[index]!.type !== 'string' : columns[index]!.type !== output.type))) failure();
  const groups = new Set<string>();
  const ranking = contract.operations.find((operation) => operation.kind === 'ranking');
  let previousRank = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== names.length ||
      names.some((name) => !Object.hasOwn(row, name))) failure();
    for (const [index, column] of columns.entries()) {
      const output = outputs[index]!;
      const value = row[column.name];
      if (value === null) { if (!output.nullable) failure(); continue; }
      if (output.type === 'number' && !((typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))) ||
        (typeof value === 'number' && Number.isFinite(value)))) failure();
      else if (output.type === 'integer' && !((typeof value === 'string' && /^[+-]?\d+$/.test(value)) ||
        (typeof value === 'number' && Number.isSafeInteger(value)))) failure();
      else if (output.type === 'boolean' && typeof value !== 'boolean') failure();
      else if (output.type === 'string' && typeof value !== 'string') failure();
      else if (output.type === 'date' && (typeof value !== 'string' || !validDate(value))) failure();
      if (!['number', 'integer', 'boolean', 'string', 'date'].includes(output.type)) failure();
    }
    if (contract.result.groupKeys.length) {
      const key = JSON.stringify(contract.result.groupKeys.map((name) => row[name]));
      if (groups.has(key)) throw new Error('SQL_RESULT_DUPLICATE_GROUP');
      groups.add(key);
    }
    if (contract.result.cardinality === 'top_n') {
      if (!ranking) return failure();
      const rank = row[ranking.rankOutput];
      const rankValue = typeof rank === 'number' ? rank : typeof rank === 'string' && /^\d+$/.test(rank) ? Number(rank) : NaN;
      if (!Number.isSafeInteger(rankValue) || rankValue < 1 || rankValue > ranking.count || rankValue < previousRank) failure();
      previousRank = rankValue;
    }
  }
  if (contract.result.cardinality === 'scalar' && rows.length > 1) failure();
  const empty = rows.length === 0;
  if (empty && contract.result.emptyRows === 'invalid') failure();
  const intentionalLimit = contract.result.limit.intent === 'top_n' || contract.result.limit.intent === 'scalar';
  const possibleTruncation = !intentionalLimit && rows.length === actualLimit;
  const periodCoverage = contract.result.periodOutputs.length === 0 ? 'not_assessed' :
    contract.result.periodOutputs.every(({ output }) => names.includes(output)) ? 'complete' : 'missing';
  return {
    status: 'valid', contractSatisfied: true,
    completeness: possibleTruncation ? 'incomplete' :
      ['scalar', 'top_n'].includes(contract.result.cardinality) ? 'complete' : 'not_assessed',
    periodCoverage,
    answerVerification: 'unverified', empty, possibleTruncation, rowLimit: actualLimit,
  };
}

function validDate(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value && value.endsWith('T00:00:00.000Z');
}
