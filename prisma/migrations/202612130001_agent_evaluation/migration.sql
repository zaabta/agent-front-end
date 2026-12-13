CREATE TABLE "agent_evaluation_cases" (
 "id" UUID PRIMARY KEY, "tenant_id" TEXT NOT NULL, "user_id" TEXT NOT NULL,
 "title" TEXT NOT NULL, "suite" TEXT NOT NULL, "question" TEXT NOT NULL,
 "expected" TEXT NOT NULL, "capability" TEXT NOT NULL,
 "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "agent_evaluation_cases_tenant_id_user_id_created_at_idx" ON "agent_evaluation_cases"("tenant_id", "user_id", "created_at");
CREATE TABLE "agent_evaluation_runs" (
 "id" UUID PRIMARY KEY, "tenant_id" TEXT NOT NULL, "user_id" TEXT NOT NULL,
 "case_id" UUID NOT NULL, "snapshot" JSONB NOT NULL, "result" JSONB NOT NULL,
 "verdict" TEXT NOT NULL DEFAULT 'pending', "notes" TEXT NOT NULL DEFAULT '',
 "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "agent_evaluation_runs_tenant_id_user_id_created_at_idx" ON "agent_evaluation_runs"("tenant_id", "user_id", "created_at");
