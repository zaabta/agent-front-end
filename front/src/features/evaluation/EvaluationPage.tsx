import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, RefreshCw } from "lucide-react";
import { z } from "zod";
import { http } from "../../lib/api/client";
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
const runSchema = z.object({
  id: z.string(),
  caseId: z.string(),
  snapshot,
  verdict: verdictSchema,
  notes: z.string(),
  createdAt: z.string(),
  result: z.object({
    answer: z.string().optional(),
    outcome: z.string().optional(),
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
const empty = {
  title: "",
  suite: "General",
  question: "",
  expected: "",
  capability: "sql" as "sql" | "rag",
};
const filters = ["all", ...verdictSchema.options] as const;

export function EvaluationPage() {
  const auth = useAuth();
  const scope = ["evaluation", auth.session?.identity.tenantId, auth.session?.identity.userId];
  const qc = useQueryClient();
  const [draft, setDraft] = useState(empty);
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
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
      setSelected(run.id);
      setFilter("all");
      await qc.invalidateQueries({ queryKey: [...scope, "runs"] });
    },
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
  const active = rows.find((run) => run.id === selected);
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
          onClick={() => { void cases.refetch(); void runs.refetch(); }}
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
        {cases.isPending ? <p className="evaluation-state">Loading test cases…</p> : cases.isError ? (
          <p className="evaluation-state" role="alert">Test cases unavailable.</p>
        ) : cases.data.length ? (
          <div className="evaluation-scroll">
            <table>
              <thead><tr><th>Title</th><th>Suite</th><th>Capability</th><th>Action</th></tr></thead>
              <tbody>{cases.data.map((testCase) => (
                <tr key={testCase.id}>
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
                  <td><button className="button secondary" onClick={() => setSelected(run.id)}>Review</button></td>
                </tr>
              ))}</tbody>
            </table>
            {!rows.length && <p className="evaluation-state">No runs recorded yet.</p>}
          </div>
        )}
      </section>

      {active && <Review key={active.id} run={active} onSaved={() => qc.invalidateQueries({ queryKey: [...scope, "runs"] })} />}
    </main>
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
