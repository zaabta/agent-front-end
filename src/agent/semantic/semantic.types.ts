import type { SEMANTIC_CALCULATION_TYPES, SEMANTIC_OPERATION_TYPES } from './semantic.constants.js';
import type { ToolEvidenceResult } from '../tools/tool-registry.js';

export type SemanticOperationType = (typeof SEMANTIC_OPERATION_TYPES)[number];
export type SemanticCalculationType = (typeof SEMANTIC_CALCULATION_TYPES)[number];

export type SemanticAnalyticalIntent = {
  domain?: string;
  operations: SemanticOperationType[];
  measures: string[];
  dimensions: string[];
  filters: Array<{ member: string; operator: string; values: Array<string | number | boolean> }>;
  dateRanges: Array<{ id: string; start: string; end: string }>;
  granularity?: 'day' | 'week' | 'month' | 'quarter' | 'year';
  grouping: string[];
  sorting?: { member: string; direction: 'asc' | 'desc' };
  resultLimit?: number;
  comparison?: { baseline: string; target: string };
  calculations: Array<{
    name: string;
    title: string;
    operation: SemanticCalculationType;
    left: string;
    right: string;
    unit?: string;
  }>;
  requiredEvidence: string[];
};

export type SemanticEvidenceAssessment = NonNullable<ToolEvidenceResult['execution']>['evidence'] & { schema: 'valid' | 'invalid' };

export type SemanticCalculation = {
  name: string;
  title: string;
  operation: SemanticCalculationType;
  left: string;
  right: string;
  unit?: string;
};

export type SemanticQueryResult = {
  data: Array<Record<string, unknown>>;
  query: Record<string, unknown>;
  annotation?: Record<string, unknown>;
  source?: { system: string; database?: string };
  execution: {
    status: 'completed' | 'invalid' | 'failed';
    error?: { code: string; fieldPath?: string; message: string };
    rowCount?: number;
    latencyMs?: number;
    queryCount?: number;
  };
  analyticalIntent?: SemanticAnalyticalIntent;
  analyticalResult?: {
    periods?: Array<{ id: string; start: string; end: string; data?: Array<Record<string, unknown>>; status: 'completed' | 'invalid' | 'failed' }>;
    calculations?: Array<{ name: string; operation: SemanticCalculationType; unit: string | null }>;
    comparisons?: Array<Record<string, unknown>>;
    evidenceAssessment: SemanticEvidenceAssessment;
  };
};

export type SemanticExplanation =
  | { name: string; type: string; title: string; description?: string; meta?: Record<string, unknown>; source: string; calculation: string }
  | { status: 'unsupported'; member: string };
