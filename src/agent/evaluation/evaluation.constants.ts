export const EVALUATION_REPEAT_COUNTS = [1, 3, 5, 10] as const;
// shortcut: batches cap at 100 cases; raise only with revised execution resource limits.
export const EVALUATION_MAX_CASES_PER_BATCH = 100;
