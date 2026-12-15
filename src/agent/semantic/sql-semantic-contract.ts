import { createHmac, randomBytes } from 'node:crypto';
import type { SqlSchema, SqlParameter } from './sql-query-validator.js';

const key = randomBytes(32);
const digest = (value: unknown) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
export type SqlSemanticContract = {
  version: 1; measureId: string; grainId: string; measureField: string; groupField?: string;
  candidates: { populationId: string; partitionDimensionId: string; partitionValues: string[] }[];
  additive: true;
};
// Deliberately narrow: unsupported ASTs remain valid SQL but cannot issue a contract.
// This describes query algebra only, not snapshot stability or user intent.
export function deriveSqlSemanticContract(root: unknown, parameters: readonly SqlParameter[], schema: SqlSchema): SqlSemanticContract | undefined {
  const s = (root as any)?.SelectStmt;
  if (!s || Object.keys(s).some(k => !['targetList','fromClause','whereClause','groupClause','sortClause','limitCount','limitOption','op'].includes(k)) || (s.op && s.op !== 'SETOP_NONE')) return;
  if (s.fromClause?.length !== 1) return;
  const r = s.fromClause[0]?.RangeVar;
  if (!r?.schemaname || !r.relname || r.catalogname || r.alias?.colnames?.length) return;
  const relation = `${r.schemaname}.${r.relname}`, columns = schema[relation]?.columns;
  if (!columns) return;
  const strings = (a: any) => Array.isArray(a) && a.every(x => typeof x?.String?.sval === 'string') ? a.map(x => x.String.sval as string) : [];
  const column = (x: any): string | undefined => {
    const f = strings(x?.ColumnRef?.fields);
    const name = f.length === 1 ? f[0] : f.length === 2 && f[0] === (r.alias?.aliasname ?? r.relname) ? f[1] : undefined;
    return name && Object.hasOwn(columns, name) && columns[name].selectable ? name : undefined;
  };
  const targets = s.targetList;
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 2) return;
  let measure: string | undefined, measureField: string | undefined, group: string | undefined, groupField: string | undefined;
  for (const t of targets) {
    const v = t?.ResTarget, f = v?.val?.FuncCall;
    if (!v?.name || v.indirection?.length) return;
    if (f) {
      if (measure || Object.keys(f).some(k => !['funcname','args','funcformat','location'].includes(k)) || strings(f.funcname).join('.') !== 'sum' || f.args?.length !== 1) return;
      measure = column(f.args[0]); measureField = v.name;
      if (!measure || columns[measure].classification !== 'AGGREGATE' || !['numeric','smallint','integer','bigint'].includes(columns[measure].databaseType ?? '')) return;
    } else {
      if (group) return;
      group = column(v.val); groupField = v.name;
      if (!group || columns[group].classification !== 'INTERNAL' || columns[group].databaseType !== 'text') return;
    }
  }
  if (!measure || !measureField || (group ? s.groupClause?.length !== 1 || column(s.groupClause[0]) !== group : s.groupClause?.length)) return;
  const predicates = s.whereClause?.BoolExpr?.boolop === 'AND_EXPR' ? s.whereClause.BoolExpr.args : [s.whereClause];
  if (!Array.isArray(predicates) || !predicates.length) return;
  const filters = new Map<string,string>();
  for (const p of predicates) {
    const e = p?.A_Expr;
    if (!e || e.kind !== 'AEXPR_OP' || strings(e.name).join('.') !== '=') return;
    const c = column(e.lexpr), type = c && columns[c].databaseType;
    if (!c || filters.has(c) || !['smallint','integer','bigint'].includes(type ?? '')) return;
    const cast = e.rexpr?.TypeCast;
    if (cast && !['int2','int4','int8','pg_catalog.int2','pg_catalog.int4','pg_catalog.int8'].includes(strings(cast.typeName?.names).join('.'))) return;
    if (cast?.typeName?.typmods?.length || cast?.typeName?.arrayBounds?.length) return;
    const n = (cast ? cast.arg : e.rexpr)?.ParamRef?.number;
    const value = parameters[n - 1];
    if (!Number.isInteger(n) || typeof value !== 'string' || !/^[+-]?\d{1,19}$/.test(value)) return;
    filters.set(c, BigInt(value).toString());
  }
  const ordered = [...filters].sort(([a],[b]) => a.localeCompare(b));
  return { version: 1, additive: true, measureId: digest([relation,'sum',measure]), grainId: digest([relation,group ?? null]), measureField, ...(groupField ? {groupField} : {}),
    candidates: ordered.map(([c,v]) => ({ populationId: digest([relation,ordered.filter(([name]) => name !== c)]), partitionDimensionId: digest([relation,c]), partitionValues: [digest([relation,c,v])] })) };
}
