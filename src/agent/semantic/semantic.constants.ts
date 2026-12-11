export const SEMANTIC_OPERATION_TYPES = [
  'aggregate',
  'ranking',
  'comparison',
  'trend',
  'distribution',
  'ratio',
  'difference',
  'percentage_change',
  'grouped_aggregation',
  'multi_step',
] as const;

export const SEMANTIC_CALCULATION_TYPES = ['difference', 'ratio', 'percentage_change'] as const;

export const METRIC_AGGREGATIONS = ['sum', 'avg', 'min', 'max', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp'] as const;
