import type { SemanticCalculation } from './semantic.types.js';

type Decimal = { units: bigint; scale: number };

function decimal(value: unknown): Decimal | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(text);
  if (!match) return undefined;
  const fraction = match[3] ?? '';
  const units = BigInt(`${match[1]}${match[2]}${fraction}`);
  return { units, scale: fraction.length };
}

function aligned(left: Decimal, right: Decimal) {
  const scale = Math.max(left.scale, right.scale);
  const power = 10n ** BigInt(scale);
  return { left: left.units * 10n ** BigInt(scale - left.scale), right: right.units * 10n ** BigInt(scale - right.scale), scale, power };
}

function format(units: bigint, scale: number) {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  if (!scale) return `${negative ? '-' : ''}${absolute}`;
  const digits = absolute.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/u, '');
  return `${negative ? '-' : ''}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ''}`;
}

function divide(numerator: bigint, denominator: bigint, scale = 8): string | undefined {
  if (denominator === 0n) return undefined;
  const factor = 10n ** BigInt(scale);
  const absoluteNumerator = numerator < 0n ? -numerator : numerator;
  const absoluteDenominator = denominator < 0n ? -denominator : denominator;
  let quotient = absoluteNumerator * factor / absoluteDenominator;
  const remainder = absoluteNumerator * factor % absoluteDenominator;
  if (remainder * 2n >= absoluteDenominator) quotient++;
  if ((numerator < 0n) !== (denominator < 0n)) quotient = -quotient;
  return format(quotient, scale);
}

export function calculateSemanticValue(calculation: SemanticCalculation, row: Record<string, unknown>) {
  const left = decimal(row[calculation.left]);
  const right = decimal(row[calculation.right]);
  if (!left || !right) return { status: 'incomplete' as const, reason: 'calculation_operand_missing_or_non_numeric' };
  const values = aligned(left, right);
  if (calculation.operation === 'difference')
    return { status: 'complete' as const, value: format(values.right - values.left, values.scale), ...(calculation.unit ? { unit: calculation.unit } : {}) };
  if (values.left === 0n && calculation.operation === 'percentage_change')
    return { status: 'incomplete' as const, reason: 'percentage_change_baseline_is_zero' };
  const numerator = calculation.operation === 'ratio'
    ? values.left
    : (values.right - values.left) * 100n;
  const denominator = calculation.operation === 'ratio' ? values.right : values.left;
  const value = divide(numerator, denominator);
  return value === undefined
    ? { status: 'incomplete' as const, reason: 'calculation_denominator_is_zero' }
    : { status: 'complete' as const, value, ...(calculation.unit ? { unit: calculation.unit } : {}) };
}

export function rankSemanticRows<T extends Record<string, unknown>>(
  rows: T[], member: string, direction: 'asc' | 'desc', limit: number,
) {
  const sign = direction === 'asc' ? 1 : -1;
  return rows.map((row, index) => ({ row, index, value: decimal(row[member]) }))
    .sort((left, right) => {
      if (!left.value || !right.value) return left.index - right.index;
      const order = aligned(left.value, right.value);
      const compared = order.left < order.right ? -1 : order.left > order.right ? 1 : 0;
      return compared * sign || left.index - right.index;
    })
    .slice(0, limit)
    .map(({ row }) => row);
}
