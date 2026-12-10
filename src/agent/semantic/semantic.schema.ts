import { z } from 'zod';
import { SEMANTIC_CALCULATION_TYPES, SEMANTIC_OPERATION_TYPES } from './semantic.constants.js';

const semanticDateRangeSchema = z.object({
  id: z.string().min(1).max(80),
  start: z.string().min(1).max(40),
  end: z.string().min(1).max(40),
}).strict();

export const semanticAnalyticalIntentSchema = z.object({
  domain: z.string().min(1).max(120).optional(),
  operations: z.array(z.enum(SEMANTIC_OPERATION_TYPES)).min(1).max(10),
  measures: z.array(z.string().min(1).max(120)).max(12),
  dimensions: z.array(z.string().min(1).max(120)).max(12),
  filters: z.array(z.object({
    member: z.string().min(1).max(120),
    operator: z.string().min(1).max(40),
    values: z.array(z.union([z.string().max(250), z.number(), z.boolean()])).max(20),
  }).strict()).max(20),
  dateRanges: z.array(semanticDateRangeSchema).max(4),
  granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).optional(),
  grouping: z.array(z.string().min(1).max(120)).max(12),
  sorting: z.object({ member: z.string().min(1).max(120), direction: z.enum(['asc', 'desc']) }).strict().optional(),
  resultLimit: z.number().int().min(1).max(100).optional(),
  comparison: z.object({ baseline: z.string().min(1).max(80), target: z.string().min(1).max(80) }).strict().optional(),
  calculations: z.array(z.object({
    name: z.string().min(1).max(120),
    title: z.string().min(1).max(120),
    operation: z.enum(SEMANTIC_CALCULATION_TYPES),
    left: z.string().min(1).max(120),
    right: z.string().min(1).max(120),
    unit: z.string().min(1).max(40).optional(),
  }).strict()).max(12),
  requiredEvidence: z.array(z.string().min(1).max(120)).max(24),
}).strict();

export type SemanticAnalyticalIntentInput = z.input<typeof semanticAnalyticalIntentSchema>;

export const semanticCubeQuerySchema = z.object({
  measures: z.array(z.string().min(1).max(120)).max(12).optional(),
  dimensions: z.array(z.string().min(1).max(120)).max(12).optional(),
  segments: z.array(z.string().min(1).max(120)).max(12).optional(),
  filters: z.array(z.object({
    member: z.string().min(1).max(120),
    operator: z.enum(['equals', 'notEquals', 'contains', 'notContains', 'gt', 'gte', 'lt', 'lte']),
    values: z.array(z.union([z.string().max(250), z.number(), z.boolean()])).min(1).max(20),
  }).strict()).max(20).optional(),
  timeDimensions: z.array(z.object({
    dimension: z.string().min(1).max(120),
    granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).optional(),
    dateRange: z.union([z.string().max(80), z.tuple([z.string().max(40), z.string().max(40)])]).optional(),
    compareDateRange: z.array(z.tuple([z.string().max(40), z.string().max(40)])).max(4).optional(),
  }).strict()).max(3).optional(),
  order: z.record(z.string().max(120), z.enum(['asc', 'desc'])).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

export const semanticQueryToolInputSchema = z.object({
  query: semanticCubeQuerySchema,
  intent: semanticAnalyticalIntentSchema.optional(),
}).strict();

export type SemanticCubeQuery = z.infer<typeof semanticCubeQuerySchema>;
