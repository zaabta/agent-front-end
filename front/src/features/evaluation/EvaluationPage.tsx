import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ChevronDown, ChevronRight, CircleAlert, Clock3, Folder, Gauge, ListChecks, Play, RefreshCw } from "lucide-react";
import { z } from "zod";
import { http } from "../../lib/api/client";
import { normalizeApiError } from "../../lib/api/errors";
import { useAuth } from "../../lib/auth/AuthProvider";
import { AgentAnswer } from "../agent/AgentAnswer";
import "./evaluation.css";

const snapshot = z.object({
  title: z.string(),
  suite: z.string(),
  question: z.string(),
  expected: z.string(),
  capability: z.enum(["sql", "rag"]),
});
const caseSchema = snapshot.extend({ id: z.string(), createdAt: z.string() });
const verdictSchema = z.enum(["pending", "correct", "partial", "incorrect"]);
const diagnosticRowsSchema = z.array(z.object({
  cached: z.boolean().optional(),
  rows: z.number().optional(),
  protectedCells: z.number().optional(),
  redactedCells: z.number().optional(),
  nullCells: z.number().optional(),
  repeatedTokenGroups: z.number().optional(),
  structurePresent: z.boolean().optional(),
  contextTruncated: z.boolean().optional(),
}));
const diagnosticSchema = z.object({
  event: z.string(),
  requestId: z.string().optional(),
  phase: z.string().optional(),
  failureType: z.string().optional(),
  errorCode: z.string().optional(),
  omittedEvents: z.number().optional(),
  toolId: z.string().optional(),
  status: z.string().optional(),
  recoverable: z.boolean().optional(),
  authorization: z.string().optional(),
  completeness: z.string().optional(),
  answerVerified: z.string().optional(),
  intentSatisfied: z.boolean().optional(),
  reason: z.string().optional(),
  execution: z.string().optional(),
  mode: z.string().optional(),
  route: z.string().optional(),
  outcome: z.string().optional(),
  availableToolIds: z.array(z.string()).optional(),
  selectedToolId: z.string().optional(),
  selectedToolIds: z.array(z.string()).optional(),
  localMeasureKind: z.string().nullable().optional(),
  terminationReason: z.string().optional(),
  selectedOperation: z.string().optional(),
  evidenceStatus: z.string().optional(),
  evidenceCount: z.number().optional(),
  evidenceGapCount: z.number().optional(),
  answerStatus: z.string().optional(),
  requested: z.boolean().optional(),
  verifiable: z.boolean().optional(),
  requiredRows: z.number().optional(),
  missingRows: z.number().nullable().optional(),
  rows: z.number().optional(),
  input: diagnosticRowsSchema.optional(),
  protected: diagnosticRowsSchema.optional(),
  included: diagnosticRowsSchema.optional(),
  evidenceBudget: z.number().optional(),
  evidenceChars: z.number().optional(),
  evidenceOmitted: z.boolean().optional(),
  useBindings: z.boolean().optional(),
  bindingCount: z.number().optional(),
  cellReferencesUsed: z.number().optional(),
  protectedReferencesUsed: z.number().optional(),
  attempt: z.number().optional(),
  issueCodes: z.array(z.string()).optional(),
  astNodeType: z.string().optional(),
  fieldPath: z.string().optional(),
  databaseCode: z.string().optional(),
  candidateAttempts: z.number().optional(),
  generationAttempts: z.number().optional(),
  deadlineReached: z.boolean().optional(),
  hasRepairGuidance: z.boolean().optional(),
  validationIssues: z.array(z.object({ path: z.string(), code: z.string() })).optional(),
  iteration: z.number().optional(),
  schemaValidationOutcome: z.string().optional(),
  structuredOutputAttempts: z.number().optional(),
  latencyMs: z.number().optional(),
  durationMs: z.number().optional(),
  planningIterations: z.number().optional(),
  toolExecutions: z.number().optional(),
  llmCalls: z.number().optional(),
  privacy: z.object({
    maskedValues: z.number(),
    redactedValues: z.number(),
    restoredValues: z.number(),
    unresolvedReferences: z.number(),
    unresolvedRequestReferences: z.number(),
    restorationMs: z.number(),
  }).optional(),
});
const runSchema = z.object({
  id: z.string(),
  caseId: z.string(),
  batchId: z.string().nullable().optional(),
  attemptNumber: z.number().nullable().optional(),
  snapshot,
  verdict: verdictSchema,
  notes: z.string(),
  createdAt: z.string(),
  result: z.object({
    diagnostics: z.array(diagnosticSchema).max(100).optional(),
    answer: z.string().optional(),
    outcome: z.string().optional(),
    executionStatus: z.enum(["completed", "failed"]).optional(),
    error: z.string().optional(),
    timing: z.record(z.string(), z.number().nullable()).optional(),
    toolsCalled: z.array(z.string()).optional(),
    usage: z.array(z.object({
      role: z.string().nullable(),
      provider: z.string(),
      modelId: z.string(),
      totalTokens: z.number().nullable(),
    })).optional(),
  }),
});
type Run = z.infer<typeof runSchema>;
type Diagnostic = z.infer<typeof diagnosticSchema>;
const batchStatus = z.enum(["PENDING", "RUNNING", "COMPLETED", "CANCELLED", "FAILED"]);
const batchSchema = z.object({
  id: z.string(), status: batchStatus, caseIds: z.array(z.string()), suite: z.string().nullable(), repeatCount: z.number(),
  totalExecutions: z.number(), completedExecutions: z.number(), successfulExecutions: z.number(), failedExecutions: z.number(),
  remainingExecutions: z.number().optional(), currentCaseId: z.string().nullable(), currentAttempt: z.number().nullable(),
  createdAt: z.string(), finishedAt: z.string().nullable().optional(), failureCode: z.string().nullable().optional(),
});
const batchDetailSchema = batchSchema.extend({
  summary: z.object({ executionSuccessRate: z.number().nullable(), reviewedAnswerAccuracy: z.number().nullable(), reviewedRuns: z.number(),
    averageLatencyMs: z.number().nullable(), rendererUsage: z.record(z.string(), z.number()), knownTotalTokens: z.number().nullable(),
    knownTokenRecords: z.number(), unknownTokenRecords: z.number(), unknownUsageRuns: z.number() }),
});
const empty = {
  title: "",
  suite: "General",
  question: "",
  expected: "",
  capability: "sql" as "sql" | "rag",
};
const filters = ["all", ...verdictSchema.options] as const;
const batchFilters = ["all", ...batchStatus.options] as const;
const repeats = [1, 3, 5, 10] as const;

function batchStartMessage(error: unknown) {
  const apiError = normalizeApiError(error);
  if (apiError.code === "EVALUATION_BATCH_ALREADY_ACTIVE") return "A batch is already running. Stop it or wait for it to finish before starting another.";
  if (apiError.code === "INVALID_EVALUATION_BATCH_CASES") return "The selected cases are unavailable or exceed the 100-case batch limit. Refresh the list and try again.";
  if (apiError.code === "INVALID_EVALUATION_BATCH") return "Check the repeat count and selected cases, then try again.";
  if (!apiError.status) return "Could not reach the evaluation service. Check your connection and try again.";
  if (apiError.status === 403) return "You do not have permission to start evaluation batches.";
  return "The batch could not be started. Please try again.";
}

export function EvaluationPage() {
  const auth = useAuth();
  const scope = ["evaluation", auth.session?.identity.tenantId, auth.session?.identity.userId];
  const qc = useQueryClient();
  const [draft, setDraft] = useState(empty);
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const [selectedCaseIds, setSelectedCaseIds] = useState<string[]>([]);
  const [repeatCount, setRepeatCount] = useState<(typeof repeats)[number]>(1);
  const [suite, setSuite] = useState("");
  const [batchMode, setBatchMode] = useState<"all" | "selected" | "suite">("all");
  const [batchStatusFilter, setBatchStatusFilter] = useState<(typeof batchFilters)[number]>("all");
  const [expandedBatch, setExpandedBatch] = useState("");
  const [batchSelectedRun, setBatchSelectedRun] = useState<Run>();
  const cases = useQuery({
    queryKey: [...scope, "cases"],
    queryFn: async ({ signal }) => z.array(caseSchema).parse((await http.get("/api/evaluation/cases", { signal })).data),
    retry: false,
  });
  const runs = useQuery({
    queryKey: [...scope, "runs"],
    queryFn: async ({ signal }) => z.array(runSchema).parse((await http.get("/api/evaluation/runs", { signal })).data),
    retry: false,
  });
  const batches = useQuery({
    queryKey: [...scope, "batches", batchStatusFilter],
    queryFn: async ({ signal }) => z.array(batchSchema).parse((await http.get("/api/evaluation/batches", {
      params: batchStatusFilter === "all" ? undefined : { status: batchStatusFilter }, signal,
    })).data),
    retry: false,
  });
  const activeBatches = useQuery({
    queryKey: [...scope, "batches-active"],
    queryFn: async ({ signal }) => z.array(batchSchema).parse((await http.get("/api/evaluation/batches", { signal })).data)
      .filter((batch) => batch.status === "RUNNING" || batch.status === "PENDING"),
    refetchInterval: (query) => query.state.data?.length ? 1500 : false,
    retry: false,
  });
  const create = useMutation({
    mutationFn: async () => http.post("/api/evaluation/cases", draft),
    onSuccess: async () => {
      setDraft(empty);
      await qc.invalidateQueries({ queryKey: [...scope, "cases"] });
    },
  });
  const execute = useMutation({
    mutationFn: async (id: string) => runSchema.parse((await http.post(
      `/api/evaluation/cases/${encodeURIComponent(id)}/run`,
      {},
      { timeout: 240000 },
    )).data),
    onSuccess: async (run) => {
      setBatchSelectedRun(undefined);
      setSelected(run.id);
      setFilter("all");
      await qc.invalidateQueries({ queryKey: [...scope, "runs"] });
    },
  });
  const startBatch = useMutation({
    mutationFn: async (body: { selection: "all" } | { selection: "selected"; caseIds: string[] } | { selection: "suite"; suite: string }) =>
      batchSchema.parse((await http.post("/api/evaluation/batches", { ...body, repeatCount })).data),
    onSuccess: async (batch) => {
      setExpandedBatch(batch.id);
      setBatchStatusFilter("all");
      await Promise.all([qc.invalidateQueries({ queryKey: [...scope, "batches"] }), qc.invalidateQueries({ queryKey: [...scope, "batches-active"] })]);
    },
  });
  const stopBatch = useMutation({
    mutationFn: (id: string) => http.post(`/api/evaluation/batches/${encodeURIComponent(id)}/cancel`),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: [...scope, "batches"] }), qc.invalidateQueries({ queryKey: [...scope, "batches-active"] })]),
  });
  const rows = runs.data ?? [];
  const reviewed = rows.filter((run) => run.verdict !== "pending");
  const correct = reviewed.filter((run) => run.verdict === "correct").length;
  const timings = rows.flatMap((run) =>
    typeof run.result.timing?.totalMs === "number" ? [run.result.timing.totalMs] : [],
  );
  const averageLatency = timings.length
    ? `${(timings.reduce((total, value) => total + value, 0) / timings.length / 1000).toFixed(1)} s`
    : "—";
  const active = batchSelectedRun ?? rows.find((run) => run.id === selected);
  const activeBatch = activeBatches.data?.[0];
  const selectedCount = selectedCaseIds.length;
  const visibleCases = cases.data ?? [];
  const suites = [...new Set(visibleCases.map((item) => item.suite))].sort();
  const caseTitles = new Map(visibleCases.map((item) => [item.id, item.title]));
  const plannedCases = batchMode === "selected" ? selectedCount
    : batchMode === "suite" ? visibleCases.filter((item) => item.suite === suite).length
      : visibleCases.length;
  const executionCount = plannedCases * repeatCount;
  const runAll = () => startBatch.mutate({ selection: "all" });
  const runSelected = () => selectedCaseIds.length && startBatch.mutate({ selection: "selected", caseIds: selectedCaseIds });
  const runSuite = () => suite && startBatch.mutate({ selection: "suite", suite });
  useEffect(() => {
    if (activeBatches.data) void qc.invalidateQueries({ queryKey: [...scope, "batches"] });
  }, [activeBatches.data?.[0]?.id, activeBatches.data?.[0]?.status, activeBatches.data?.[0]?.completedExecutions,
    auth.session?.identity.tenantId, auth.session?.identity.userId, qc]);
  const metrics = [
    { label: "Recent runs", value: rows.length },
    { label: "Reviewed", value: reviewed.length },
    { label: "Human accuracy", value: reviewed.length ? `${((correct / reviewed.length) * 100).toFixed(1)}%` : "—" },
    { label: "Average latency", value: averageLatency },
  ];

  return (
    <main className="evaluation-page">
      <header className="page-intro">
        <div>
          <div className="eyebrow">AGENT STUDIO</div>
          <h1>Evaluation</h1>
          <p>Run saved questions and review answers against expected results.</p>
        </div>
        <button
          className="button secondary"
          onClick={() => { void cases.refetch(); void runs.refetch(); void batches.refetch(); void activeBatches.refetch(); }}
          aria-label="Refresh evaluation data"
        >
          <RefreshCw size={15} /> Refresh
        </button>
      </header>

      <section className="evaluation-metrics" aria-label="Evaluation summary">
        {metrics.map(({ label, value }) => (
          <article className="panel evaluation-metric" key={label}>
            <span>{label}</span>
            <strong>{value}</strong>
          </article>
        ))}
      </section>
      <p className="evaluation-note">
        Metrics cover the latest 100 runs. Partial reviews are not counted as correct;
        execution success does not measure answer accuracy.
      </p>

      {activeBatch && (
        <section className="panel evaluation-batch-progress" aria-live="polite">
          <div className="evaluation-batch-progress-top">
            <div><span className="eyebrow">ACTIVE BATCH</span><strong>{activeBatch.status}</strong></div>
            <button className="button secondary" disabled={stopBatch.isPending || activeBatch.status === "PENDING" && stopBatch.isPending}
              onClick={() => stopBatch.mutate(activeBatch.id)}>{activeBatch.status === "PENDING" ? "Cancel Batch" : "Stop Batch"}</button>
          </div>
          <progress max={activeBatch.totalExecutions} value={activeBatch.completedExecutions} />
          <p>{activeBatch.completedExecutions} / {activeBatch.totalExecutions} executions · {activeBatch.remainingExecutions ?? activeBatch.totalExecutions - activeBatch.completedExecutions} remaining</p>
          <p>Current test: {activeBatch.currentCaseId ? caseTitles.get(activeBatch.currentCaseId) ?? "Loading test case" : "Preparing next test"}
            {activeBatch.currentAttempt ? ` · attempt ${activeBatch.currentAttempt} of ${activeBatch.repeatCount}` : ""}</p>
        </section>
      )}

      <section className="panel evaluation-section">
        <div className="panel-heading">
          <div>
            <h3>Create test case</h3>
            <p>Save a question and its expected answer for repeatable review.</p>
          </div>
        </div>
        <form
          className="evaluation-form"
          onSubmit={(event) => { event.preventDefault(); create.mutate(); }}
        >
          <label>
            Title
            <input required maxLength={120} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
          </label>
          <label>
            Suite
            <input required maxLength={120} value={draft.suite} onChange={(event) => setDraft({ ...draft, suite: event.target.value })} />
          </label>
          <label>
            Capability
            <select value={draft.capability} onChange={(event) => setDraft({ ...draft, capability: event.target.value === "rag" ? "rag" : "sql" })}>
              <option value="sql">SQL Analytics</option>
              <option value="rag">RAG</option>
            </select>
          </label>
          <label className="evaluation-form-wide">
            Question
            <textarea required maxLength={6000} value={draft.question} onChange={(event) => setDraft({ ...draft, question: event.target.value })} />
          </label>
          <label className="evaluation-form-wide">
            Expected answer
            <textarea required maxLength={60000} value={draft.expected} onChange={(event) => setDraft({ ...draft, expected: event.target.value })} />
          </label>
          <div className="evaluation-form-actions">
            <button className="button primary" disabled={create.isPending}>
              {create.isPending ? "Saving…" : "Save test case"}
            </button>
            {create.isError && <p role="alert">Could not save test case.</p>}
          </div>
        </form>
      </section>

      <section className="panel evaluation-section">
        <div className="panel-heading">
          <div>
            <h3>Test cases</h3>
            <p>Run a saved case to record a new answer for review.</p>
          </div>
          <span className="evaluation-count">{cases.data?.length ?? 0}</span>
        </div>
        <div className="evaluation-batch-controls">
          <div className="evaluation-batch-main-row">
            <div className="evaluation-batch-options">
              <label className="evaluation-filter"><span><Clock3 size={13} /> Repeat each case</span><select value={repeatCount} onChange={(event) => setRepeatCount(Number(event.target.value) as (typeof repeats)[number])}>
                {repeats.map((count) => <option key={count} value={count}>{count} {count === 1 ? "time" : "times"}</option>)}
              </select></label>
              <label className="evaluation-filter"><span><Folder size={13} /> Suite</span><select value={suite} onChange={(event) => { setSuite(event.target.value); setBatchMode("suite"); }}>
                <option value="">Choose suite</option>{suites.map((name) => <option key={name}>{name}</option>)}
              </select></label>
              <div className="evaluation-batch-count"><span><Gauge size={13} /> Planned executions</span><strong>{executionCount}</strong></div>
            </div>
            <div className="evaluation-batch-action-group">
            <div className="evaluation-batch-actions">
              <button className={`button ${batchMode === "all" ? "primary" : "secondary"}`} onClick={() => { setBatchMode("all"); runAll(); }} disabled={startBatch.isPending || Boolean(activeBatch) || !visibleCases.length}>
                <Play size={15} /><span><strong>Run All</strong></span>
              </button>
              <button className={`button ${batchMode === "selected" ? "primary" : "secondary"}`} onClick={() => { setBatchMode("selected"); runSelected(); }} disabled={startBatch.isPending || Boolean(activeBatch) || !selectedCount}>
                <ListChecks size={16} /><span><strong>Run Selected ({selectedCount})</strong></span>
              </button>
              <button className={`button ${batchMode === "suite" ? "primary" : "secondary"}`} onClick={() => { setBatchMode("suite"); runSuite(); }} disabled={startBatch.isPending || Boolean(activeBatch) || !suite || !visibleCases.some((item) => item.suite === suite)}>
                <Folder size={16} /><span><strong>Run Suite</strong></span>
              </button>
            </div>
            </div>
          </div>
          {startBatch.isError && <div className="evaluation-batch-start-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{batchStartMessage(startBatch.error)}</span></div>}
        </div>
        {cases.isPending ? <p className="evaluation-state">Loading test cases…</p> : cases.isError ? (
          <p className="evaluation-state" role="alert">Test cases unavailable.</p>
        ) : cases.data.length ? (
          <div className="evaluation-scroll">
            <table>
              <thead><tr><th><input aria-label="Select all cases" type="checkbox" checked={visibleCases.length > 0 && selectedCaseIds.length === visibleCases.length}
                onChange={(event) => { setSelectedCaseIds(event.target.checked ? visibleCases.map((item) => item.id) : []); setBatchMode("selected"); }} /></th><th>Title</th><th>Suite</th><th>Capability</th><th>Action</th></tr></thead>
              <tbody>{cases.data.map((testCase) => (
                <tr key={testCase.id}>
                  <td><input type="checkbox" aria-label={`Select ${testCase.title}`} checked={selectedCaseIds.includes(testCase.id)} onChange={(event) => { setSelectedCaseIds(event.target.checked
                    ? [...selectedCaseIds, testCase.id] : selectedCaseIds.filter((id) => id !== testCase.id)); setBatchMode("selected"); }} /></td>
                  <td className="evaluation-primary-cell">{testCase.title}</td>
                  <td>{testCase.suite}</td>
                  <td><span className="evaluation-capability">{testCase.capability === "sql" ? "SQL Analytics" : "RAG"}</span></td>
                  <td>
                    <button className="button secondary" disabled={execute.isPending} onClick={() => execute.mutate(testCase.id)}>
                      {execute.isPending && execute.variables === testCase.id ? "Running…" : "Run"}
                    </button>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p className="evaluation-state">No test cases yet. Create one above to get started.</p>}
        {execute.isError && <p className="evaluation-error" role="alert">Run request failed. Refresh history before retrying.</p>}
      </section>

      <section className="panel evaluation-section">
        <div className="panel-heading evaluation-history-heading">
          <div><h3>Batch history</h3><p>Track background runs, repetitions and reviewed results.</p></div>
          <label className="evaluation-filter"><span>Batch status</span><select value={batchStatusFilter} onChange={(event) => setBatchStatusFilter(event.target.value as (typeof batchFilters)[number])}>
            {batchFilters.map((value) => <option key={value} value={value}>{value === "all" ? "All statuses" : value.toLowerCase()}</option>)}
          </select></label>
        </div>
        {batches.isPending ? <p className="evaluation-state">Loading batches…</p> : batches.isError ? <p className="evaluation-state" role="alert">Batch history unavailable.</p>
          : batches.data?.length ? <div className="evaluation-batch-list">{batches.data.map((batch) => <BatchCard key={batch.id} batch={batch}
            expanded={expandedBatch === batch.id} onToggle={() => setExpandedBatch(expandedBatch === batch.id ? "" : batch.id)}
            caseTitles={caseTitles} onReview={(run) => { setBatchSelectedRun(run); setSelected(run.id); }} />)}</div>
            : <p className="evaluation-state">No batches recorded yet.</p>}
      </section>

      <section className="panel evaluation-section">
        <div className="panel-heading evaluation-history-heading">
          <div>
            <h3>Run history</h3>
            <p>Review outcomes and inspect recorded answers.</p>
          </div>
          <label className="evaluation-filter">
            <span>Review status</span>
            <select value={filter} onChange={(event) => setFilter(event.target.value as (typeof filters)[number])}>
              {filters.map((value) => <option key={value} value={value}>{value === "all" ? "All statuses" : value}</option>)}
            </select>
          </label>
        </div>
        {runs.isPending ? <p className="evaluation-state">Loading run history…</p> : runs.isError ? (
          <p className="evaluation-state" role="alert">Run history unavailable.</p>
        ) : (
          <div className="evaluation-scroll">
            <table>
              <thead><tr><th>Test</th><th>Execution</th><th>Review</th><th>Latency</th><th>Date</th><th>Details</th></tr></thead>
              <tbody>{rows.filter((run) => filter === "all" || run.verdict === filter).map((run) => (
                <tr key={run.id}>
                  <td className="evaluation-primary-cell">{run.snapshot.title}</td>
                  <td>{run.result.outcome ?? "Unknown"}</td>
                  <td><span className={`evaluation-verdict is-${run.verdict}`}>{run.verdict}</span></td>
                  <td>{run.result.timing?.totalMs ?? "—"}{run.result.timing?.totalMs == null ? "" : " ms"}</td>
                  <td>{new Date(run.createdAt).toLocaleString()}</td>
                  <td><button className="button secondary" onClick={() => { setBatchSelectedRun(undefined); setSelected(run.id); }}>Review</button></td>
                </tr>
              ))}</tbody>
            </table>
            {!rows.length && <p className="evaluation-state">No runs recorded yet.</p>}
          </div>
        )}
      </section>

      {active && <Review key={active.id} run={active} onSaved={async () => {
        await Promise.all([qc.invalidateQueries({ queryKey: [...scope, "runs"] }), qc.invalidateQueries({ queryKey: [...scope, "batches"] }),
          ...(batchSelectedRun?.batchId ? [qc.invalidateQueries({ queryKey: ["evaluation", "batch", batchSelectedRun.batchId] })] : [])]);
      }} />}
    </main>
  );
}

function BatchCard({ batch, expanded, onToggle, caseTitles, onReview }: {
  batch: z.infer<typeof batchSchema>; expanded: boolean; onToggle: () => void;
  caseTitles: Map<string, string>; onReview: (run: Run) => void;
}) {
  const [page, setPage] = useState(0);
  const detail = useQuery({
    queryKey: ["evaluation", "batch", batch.id, batch.status],
    queryFn: async ({ signal }) => batchDetailSchema.parse((await http.get(`/api/evaluation/batches/${encodeURIComponent(batch.id)}`, { signal })).data),
    enabled: expanded,
    retry: false,
  });
  const batchRuns = useQuery({
    queryKey: ["evaluation", "batch-runs", batch.id, page],
    queryFn: async ({ signal }) => {
      const response = (await http.get(`/api/evaluation/batches/${encodeURIComponent(batch.id)}/runs`, { params: { offset: page * 50, limit: 50 }, signal })).data;
      return z.object({ runs: z.array(runSchema), total: z.number(), offset: z.number(), limit: z.number() }).parse(response);
    },
    enabled: expanded,
    refetchInterval: expanded && (batch.status === "RUNNING" || batch.status === "PENDING") ? 1500 : false,
    retry: false,
  });
  const summary = detail.data?.summary;
  return (
    <article className="evaluation-batch-card">
      <button className="evaluation-batch-toggle" onClick={onToggle} aria-expanded={expanded}>
        {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        <span className={`evaluation-verdict is-${batch.status.toLowerCase()}`}>{batch.status.toLowerCase()}</span>
        <strong>{batch.suite ? `Suite: ${batch.suite}` : `${batch.caseIds.length} test cases`}</strong>
        <span>{batch.repeatCount}× · {batch.totalExecutions} executions</span>
        <span>{batch.completedExecutions}/{batch.totalExecutions}</span>
        <time>{new Date(batch.createdAt).toLocaleString()}</time>
      </button>
      {expanded && <div className="evaluation-batch-detail">
        <progress max={batch.totalExecutions} value={batch.completedExecutions} />
        {batch.failureCode && <p className="evaluation-error" role="alert">Batch stopped: {batch.failureCode}</p>}
        <div className="evaluation-batch-stats">
          <span>Execution success <strong>{summary?.executionSuccessRate == null ? "—" : `${(summary.executionSuccessRate * 100).toFixed(1)}%`}</strong></span>
          <span>Reviewed accuracy <strong>{summary?.reviewedAnswerAccuracy == null ? "—" : `${(summary.reviewedAnswerAccuracy * 100).toFixed(1)}%`}</strong> ({summary?.reviewedRuns ?? 0} reviewed)</span>
          <span>Average latency <strong>{summary?.averageLatencyMs == null ? "—" : `${Math.round(summary.averageLatencyMs)} ms`}</strong></span>
          <span>Renderer use <strong>{summary ? Object.entries(summary.rendererUsage).map(([mode, count]) => `${mode.replaceAll("_", " ")}: ${count}`).join(" · ") || "—" : "—"}</strong></span>
          <span>Tokens <strong>{summary?.knownTotalTokens == null ? "Unknown" : summary.knownTotalTokens.toLocaleString()}</strong> · {summary?.unknownTokenRecords ?? 0} unknown records / {summary?.unknownUsageRuns ?? 0} runs without usage</span>
        </div>
        {detail.isError || batchRuns.isError ? <p className="evaluation-error" role="alert">Batch results unavailable.</p>
          : batchRuns.data?.runs.length ? <>
            <div className="evaluation-scroll"><table><thead><tr><th>Test</th><th>Attempt</th><th>Execution</th><th>Review</th><th>Latency</th><th></th></tr></thead>
              <tbody>{batchRuns.data.runs.map((run) => <tr key={run.id}>
                <td className="evaluation-primary-cell">{run.snapshot.title || caseTitles.get(run.caseId) || "Test case"}</td>
                <td>{run.attemptNumber ?? "—"}</td><td>{run.result.executionStatus ?? run.result.outcome ?? "Unknown"}</td>
                <td><span className={`evaluation-verdict is-${run.verdict}`}>{run.verdict}</span></td>
                <td>{run.result.timing?.totalMs == null ? "—" : `${run.result.timing.totalMs} ms`}</td>
                <td><button className="button secondary" onClick={() => onReview(run)}>Review</button></td>
              </tr>)}</tbody></table></div>
            <div className="evaluation-batch-pagination"><span>{batchRuns.data.total} runs</span>
              <button className="button secondary" disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>Previous</button>
              <button className="button secondary" disabled={(page + 1) * 50 >= batchRuns.data.total} onClick={() => setPage((value) => value + 1)}>Next</button>
            </div>
          </> : <p className="evaluation-state">No completed runs yet.</p>}
      </div>}
    </article>
  );
}

function Review({ run, onSaved }: { run: Run; onSaved: () => Promise<void> }) {
  const [verdict, setVerdict] = useState(run.verdict);
  const [notes, setNotes] = useState(run.notes);
  const save = useMutation({
    mutationFn: () => http.patch(`/api/evaluation/runs/${encodeURIComponent(run.id)}/review`, { verdict, notes }),
    onSuccess: onSaved,
  });

  return (
    <section className="panel evaluation-section evaluation-review">
      <div className="panel-heading">
        <div>
          <div className="eyebrow">RUN REVIEW</div>
          <h3>{run.snapshot.title}</h3>
          <p>{run.snapshot.question}</p>
        </div>
        <Activity className="evaluation-review-icon" size={20} aria-hidden="true" />
      </div>
      <div className="evaluation-compare">
        <article>
          <h4>Expected answer</h4>
          <AgentAnswer content={run.snapshot.expected} citations={[]} evidenceReferences={[]} />
        </article>
        <article>
          <h4>Actual answer</h4>
          <AgentAnswer content={run.result.answer ?? run.result.error ?? "No answer recorded"} citations={[]} evidenceReferences={[]} />
        </article>
      </div>
      <p className="evaluation-run-meta">
        LLM calls: {run.result.timing?.llmCalls ?? "Unknown"} · Tools: {run.result.toolsCalled?.join(", ") || "None recorded"}
      </p>
      <ExecutionDiagnostics events={run.result.diagnostics} />
      <div className="evaluation-usage">
        <h4>Model usage</h4>
        {run.result.usage?.length ? run.result.usage.map((usage, index) => (
          <p key={`${usage.provider}-${usage.modelId}-${index}`}>
            {usage.role ?? "Unknown role"} · {usage.provider}/{usage.modelId} · {usage.totalTokens ?? "Unknown"} tokens
          </p>
        )) : <p>Usage unavailable</p>}
      </div>
      <form className="evaluation-form evaluation-review-form" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
        <label>
          Human verdict
          <select value={verdict} onChange={(event) => setVerdict(verdictSchema.parse(event.target.value))}>
            {verdictSchema.options.map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className="evaluation-form-wide">
          Notes
          <textarea maxLength={4000} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </label>
        <div className="evaluation-form-actions">
          <button className="button primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save review"}</button>
          {save.isSuccess && <p role="status">Review saved.</p>}
          {save.isError && <p role="alert">Could not save review.</p>}
        </div>
      </form>
    </section>
  );
}

function ExecutionDiagnostics({ events }: { events?: Diagnostic[] }) {
  if (!events?.length) {
    return (
      <section className="evaluation-diagnostics">
        <div className="panel-heading"><div><h3>Execution Diagnostics</h3><p>No diagnostic events were saved for this run.</p></div></div>
      </section>
    );
  }

  const titles: Record<string, string> = {
    agent_planner_decision: "Planner decision",
    agent_planner_failure: "Planner failure",
    agent_tool_execution_result: "Tool execution",
    agent_tool_evidence: "Evidence status",
    atomic_sql_query_rejected: "SQL query rejected",
    atomic_sql_execution_failed: "SQL execution failed",
    atomic_sql_review_rejected: "SQL semantic review rejected",
    atomic_sql_attempts_exhausted: "SQL retries exhausted",
    agent_local_measure_gate: "Local calculation check",
    agent_answer_evidence_diagnostic: "Evidence passed to answer generation",
    agent_answer_completeness: "Answer coverage",
    agent_answer_binding_diagnostic: "Evidence reference check",
    agent_renderer: "Answer production",
    agent_answer_failure: "Answer generation failed",
    agent_graph_complete: "Execution complete",
    evaluation_execution_failed: "Evaluation execution failed",
  };
  const label = (key: string) => key.replace(/([A-Z])/g, " $1").replace(/^./, (first) => first.toUpperCase());
  const value = (item: unknown) => item === null ? "null" : typeof item === "object" ? JSON.stringify(item) : String(item);
  const totalRows = (items?: Diagnostic["input"]) => items?.reduce((total, item) => total + (item.rows ?? 0), 0);
  const summary = (event: Diagnostic) => {
    switch (event.event) {
      case "agent_planner_decision":
        return [event.selectedOperation, event.selectedToolIds?.length ? `Tools: ${event.selectedToolIds.join(", ")}` : undefined,
          `Evidence: ${event.evidenceStatus ?? "not assessed"}`].filter(Boolean).join(" · ");
      case "agent_tool_execution_result":
        return [event.toolId, event.status, event.errorCode, event.durationMs == null ? undefined : `${event.durationMs} ms`].filter(Boolean).join(" · ");
      case "agent_tool_evidence":
        return [event.authorization, `${event.completeness ?? "unknown"} evidence`,
          `${event.answerVerified ?? "unknown"} answer`, event.reason].filter(Boolean).join(" · ");
      case "atomic_sql_query_rejected":
      case "atomic_sql_execution_failed":
        return [event.errorCode, event.phase, event.databaseCode, event.fieldPath].filter(Boolean).join(" · ");
      case "atomic_sql_review_rejected":
        return event.issueCodes?.length ? `Review issues: ${event.issueCodes.join(", ")}` : "Semantic SQL review rejected this query.";
      case "atomic_sql_attempts_exhausted":
        return [event.reason, event.candidateAttempts == null ? undefined : `${event.candidateAttempts} candidates`].filter(Boolean).join(" · ");
      case "agent_local_measure_gate":
        return [event.status, event.reason].filter(Boolean).join(" · ");
      case "agent_answer_evidence_diagnostic":
        return `${totalRows(event.input) ?? 0} source rows · ${totalRows(event.included) ?? 0} rows sent to answer generation`;
      case "agent_answer_completeness":
        return event.requested
          ? `${event.requiredRows ?? "?"} required rows · ${event.missingRows ?? "unverified"} missing`
          : "No exhaustive row coverage was requested.";
      case "agent_answer_binding_diagnostic":
        return [`${event.answerStatus ?? "Answer status unknown"}`,
          `${event.cellReferencesUsed ?? 0} cell references`, `${event.protectedReferencesUsed ?? 0} protected references`].join(" · ");
      case "agent_renderer":
        return [event.mode?.replaceAll("_", " "), event.reason?.replaceAll("_", " "), event.rows == null ? undefined : `${event.rows} rows`].filter(Boolean).join(" · ");
      case "agent_graph_complete":
        return [event.outcome, event.durationMs == null ? undefined : `${event.durationMs} ms`,
          event.planningIterations == null ? undefined : `${event.planningIterations} planning steps`,
          event.toolExecutions == null ? undefined : `${event.toolExecutions} tool runs`].filter(Boolean).join(" · ");
      default:
        return [event.errorCode, event.failureType, event.reason].filter(Boolean).join(" · ") || "Diagnostic details recorded.";
    }
  };
  const state = (event: Diagnostic) => {
    if (/rejected|failure|failed|exhausted/.test(event.event) || event.status === "failed" || event.status === "invalid")
      return { label: event.event.includes("rejected") ? "Rejected" : "Failed", tone: "error" };
    if (event.event === "agent_graph_complete")
      return { label: event.outcome === "success" ? "Success" : event.outcome ?? "Completed", tone: event.outcome === "success" ? "success" : "neutral" };
    if (event.status === "executed") return { label: "Executed", tone: "success" };
    return { label: "Info", tone: "neutral" };
  };

  return (
    <section className="evaluation-diagnostics" aria-label="Execution Diagnostics">
      <div className="panel-heading">
        <div>
          <h3>Execution Diagnostics</h3>
          <p>Rejection reasons, evidence checks and answer-generation path for this run.</p>
        </div>
        <span className="evaluation-count">{events.length} events</span>
      </div>
      <ol className="evaluation-diagnostic-list">
        {events.map((event, index) => (
          <li className="evaluation-diagnostic" key={`${event.event}-${event.attempt ?? index}-${index}`}>
            <span className="evaluation-diagnostic-index">{String(index + 1).padStart(2, "0")}</span>
            <div className="evaluation-diagnostic-content">
              <div className="evaluation-diagnostic-heading">
                <div>
                  <strong>{titles[event.event] ?? label(event.event)}</strong>
                  <p>{summary(event)}</p>
                </div>
                <span className={`evaluation-diagnostic-state is-${state(event).tone}`}>{state(event).label}</span>
              </div>
              <details>
                <summary>Technical details</summary>
                <dl>
                  {Object.entries(event)
                    .filter(([key, item]) => key !== "event" && key !== "requestId" && item !== undefined)
                    .map(([key, item]) => (
                      <div key={key}><dt>{label(key)}</dt><dd>{value(item)}</dd></div>
                    ))}
                </dl>
              </details>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
