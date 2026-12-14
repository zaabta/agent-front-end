CREATE TYPE "AgentEvaluationBatchStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED');

CREATE TABLE "agent_evaluation_batches" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "status" "AgentEvaluationBatchStatus" NOT NULL DEFAULT 'PENDING',
  "case_ids" TEXT[] NOT NULL,
  "suite" TEXT,
  "repeat_count" INTEGER NOT NULL,
  "total_executions" INTEGER NOT NULL,
  "completed_executions" INTEGER NOT NULL DEFAULT 0,
  "successful_executions" INTEGER NOT NULL DEFAULT 0,
  "failed_executions" INTEGER NOT NULL DEFAULT 0,
  "current_case_id" UUID,
  "current_attempt" INTEGER,
  "cancel_requested_at" TIMESTAMP(3),
  "worker_id" TEXT,
  "lease_until" TIMESTAMP(3),
  "failure_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "started_at" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  CONSTRAINT "agent_evaluation_batches_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "agent_evaluation_runs"
  ADD COLUMN "batch_id" UUID,
  ADD COLUMN "attempt_number" INTEGER,
  ADD CONSTRAINT "agent_evaluation_runs_batch_id_fkey"
    FOREIGN KEY ("batch_id") REFERENCES "agent_evaluation_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_evaluation_runs_batch_attempt_check"
    CHECK (("batch_id" IS NULL AND "attempt_number" IS NULL) OR ("batch_id" IS NOT NULL AND "attempt_number" > 0));

CREATE INDEX "agent_evaluation_batches_tenant_id_user_id_created_at_idx"
  ON "agent_evaluation_batches"("tenant_id", "user_id", "created_at");
CREATE INDEX "agent_evaluation_batches_status_lease_until_idx"
  ON "agent_evaluation_batches"("status", "lease_until");
CREATE INDEX "agent_evaluation_runs_batch_id_created_at_idx"
  ON "agent_evaluation_runs"("batch_id", "created_at");
CREATE UNIQUE INDEX "agent_evaluation_runs_batch_id_case_id_attempt_number_key"
  ON "agent_evaluation_runs"("batch_id", "case_id", "attempt_number");
CREATE UNIQUE INDEX "agent_evaluation_batches_one_active_scope_key"
  ON "agent_evaluation_batches"("tenant_id", "user_id")
  WHERE "status" IN ('PENDING', 'RUNNING');
