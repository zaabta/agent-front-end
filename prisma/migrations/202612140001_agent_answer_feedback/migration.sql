CREATE TYPE "AgentAnswerVote" AS ENUM ('LIKE', 'DISLIKE', 'CLEAR');

CREATE TABLE "agent_execution_logs" (
  "message_id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "conversation_id" UUID NOT NULL,
  "question" TEXT NOT NULL,
  "diagnostics" JSONB NOT NULL DEFAULT '[]',
  "timing" JSONB,
  "outcome" TEXT,
  "execution_status" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_execution_logs_pkey" PRIMARY KEY ("message_id")
);

CREATE TABLE "agent_answer_feedback" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "conversation_id" UUID NOT NULL,
  "message_id" UUID NOT NULL,
  "vote" "AgentAnswerVote" NOT NULL,
  "question" TEXT NOT NULL,
  "answer" TEXT NOT NULL,
  "execution_log" JSONB NOT NULL,
  "usage" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_answer_feedback_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "agent_execution_logs_tenant_id_user_id_created_at_idx"
  ON "agent_execution_logs"("tenant_id", "user_id", "created_at");
CREATE INDEX "agent_execution_logs_conversation_id_created_at_idx"
  ON "agent_execution_logs"("conversation_id", "created_at");
CREATE INDEX "agent_answer_feedback_tenant_id_user_id_created_at_idx"
  ON "agent_answer_feedback"("tenant_id", "user_id", "created_at");
CREATE INDEX "agent_answer_feedback_conversation_id_message_id_created_at_idx"
  ON "agent_answer_feedback"("conversation_id", "message_id", "created_at");
