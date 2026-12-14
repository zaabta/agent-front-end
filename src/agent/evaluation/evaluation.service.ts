import { BadRequestException, ConflictException, Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AgentEvaluationBatchStatus, Prisma, type AgentEvaluationCase } from '@prisma/client';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AgentService } from '../agent.service.js';
import { EVALUATION_MAX_CASES_PER_BATCH, EVALUATION_REPEAT_COUNTS } from './evaluation.constants.js';

const leaseMs = 60_000;
type Selection = { mode: 'all' } | { mode: 'selected'; caseIds: string[] } | { mode: 'suite'; suite: string };
type JsonObject = Record<string, unknown>;

@Injectable()
export class EvaluationService implements OnModuleInit, OnModuleDestroy {
  private readonly workerId = randomUUID();
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService, @Inject(AgentService) private readonly agent: AgentService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.poll().catch(() => undefined), 2000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async executeCase(testCase: AgentEvaluationCase, principal: AuthPrincipal, batchId?: string, attemptNumber?: number) {
    const startedAt = Date.now();
    const diagnostics: JsonObject[] = [];
    let omittedDiagnostics = 0;
    const captureDiagnostic = (event: JsonObject) => {
      if (diagnostics.length < 100) diagnostics.push(event);
      else omittedDiagnostics++;
    };
    const savedDiagnostics = () => omittedDiagnostics
      ? [...diagnostics.slice(0, 99), { event: 'diagnostics_truncated', omittedEvents: omittedDiagnostics }]
      : diagnostics;
    let result: Prisma.InputJsonValue;
    try {
      const actual = await this.agent.test(
        testCase.question,
        { sqlAnalytics: testCase.capability === 'sql', rag: testCase.capability === 'rag', mcp: false, customTools: false },
        principal,
        captureDiagnostic,
      );
      const usage = await this.prisma.llmUsage.findMany({
        where: { tenantId: principal.tenantId, userId: principal.userId, conversationId: actual.conversationId },
        select: { role: true, provider: true, modelId: true, inputTokens: true, outputTokens: true, totalTokens: true, status: true },
      });
      result = JSON.parse(JSON.stringify({ ...actual, usage, diagnostics: savedDiagnostics() }));
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.code)
        ? error.code : 'EVALUATION_EXECUTION_FAILED';
      captureDiagnostic({ event: 'evaluation_execution_failed', errorCode: code, failureType: error instanceof Error ? error.name : 'unknown' });
      result = JSON.parse(JSON.stringify({ outcome: 'failure', executionStatus: 'failed', error: code,
        timing: { totalMs: Date.now() - startedAt }, diagnostics: savedDiagnostics() }));
    }
    const data: Prisma.AgentEvaluationRunCreateInput = {
      tenantId: principal.tenantId,
      userId: principal.userId,
      caseId: testCase.id,
      snapshot: { title: testCase.title, suite: testCase.suite, question: testCase.question, expected: testCase.expected, capability: testCase.capability },
      result,
      ...(batchId ? { batch: { connect: { id: batchId } }, attemptNumber } : {}),
    };
    return this.prisma.agentEvaluationRun.create({ data });
  }

  async createBatch(principal: AuthPrincipal, selection: Selection, repeatCount: number) {
    if (!EVALUATION_REPEAT_COUNTS.some((allowed) => allowed === repeatCount)) throw new BadRequestException('INVALID_EVALUATION_REPEAT_COUNT');
    const where = { tenantId: principal.tenantId, userId: principal.userId };
    const cases = selection.mode === 'all'
      ? await this.prisma.agentEvaluationCase.findMany({ where, orderBy: { createdAt: 'asc' }, take: EVALUATION_MAX_CASES_PER_BATCH + 1 })
      : selection.mode === 'suite'
        ? await this.prisma.agentEvaluationCase.findMany({ where: { ...where, suite: selection.suite }, orderBy: { createdAt: 'asc' }, take: EVALUATION_MAX_CASES_PER_BATCH + 1 })
        : await this.prisma.agentEvaluationCase.findMany({ where: { ...where, id: { in: selection.caseIds } }, orderBy: { createdAt: 'asc' } });
    if (!cases.length || cases.length > EVALUATION_MAX_CASES_PER_BATCH || (selection.mode === 'selected' && cases.length !== selection.caseIds.length))
      throw new ConflictException('INVALID_EVALUATION_BATCH_CASES');
    try {
      return await this.prisma.agentEvaluationBatch.create({ data: {
        ...where,
        caseIds: cases.map((item) => item.id),
        ...(selection.mode === 'suite' ? { suite: selection.suite } : {}),
        repeatCount,
        totalExecutions: cases.length * repeatCount,
      } });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') throw new ConflictException('EVALUATION_BATCH_ALREADY_ACTIVE');
      throw error;
    }
  }

  listBatches(principal: AuthPrincipal, status?: AgentEvaluationBatchStatus) {
    return this.prisma.agentEvaluationBatch.findMany({
      where: { tenantId: principal.tenantId, userId: principal.userId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' }, take: 50,
    });
  }

  async batch(principal: AuthPrincipal, id: string) {
    const batch = await this.prisma.agentEvaluationBatch.findFirst({ where: { id, tenantId: principal.tenantId, userId: principal.userId } });
    if (!batch) return null;
    const runs = await this.prisma.agentEvaluationRun.findMany({
      where: { batchId: batch.id }, select: { verdict: true, result: true }, orderBy: [{ caseId: 'asc' }, { attemptNumber: 'asc' }], take: 1000,
    });
    const reviewed = runs.filter((run) => run.verdict !== 'pending');
    const knownLatency = runs.flatMap((run) => {
      const latency = (run.result as JsonObject)?.timing;
      const value = latency && typeof latency === 'object' ? (latency as JsonObject).totalMs : undefined;
      return typeof value === 'number' ? [value] : [];
    });
    const tokenValues = runs.flatMap((run) => {
      const usage = (run.result as JsonObject)?.usage;
      return Array.isArray(usage) ? usage.map((item) => item && typeof item === 'object' ? (item as JsonObject).totalTokens : undefined) : [];
    });
    const knownTokens = tokenValues.filter((value): value is number => typeof value === 'number');
    const unknownUsageRuns = runs.filter((run) => !Array.isArray((run.result as JsonObject)?.usage) || ((run.result as JsonObject).usage as unknown[]).length === 0).length;
    const rendererModes = new Map<string, number>();
    for (const run of runs) {
      const diagnostics = (run.result as JsonObject)?.diagnostics;
      if (Array.isArray(diagnostics)) for (const event of diagnostics) {
        if (!event || typeof event !== 'object') continue;
        const item = event as JsonObject;
        if (item.event === 'agent_renderer' && typeof item.mode === 'string') rendererModes.set(item.mode, (rendererModes.get(item.mode) ?? 0) + 1);
      }
    }
    return {
      ...batch,
      remainingExecutions: Math.max(0, batch.totalExecutions - batch.completedExecutions),
      summary: {
        executionSuccessRate: batch.completedExecutions ? batch.successfulExecutions / batch.completedExecutions : null,
        reviewedAnswerAccuracy: reviewed.length ? reviewed.filter((run) => run.verdict === 'correct').length / reviewed.length : null,
        reviewedRuns: reviewed.length,
        averageLatencyMs: knownLatency.length ? knownLatency.reduce((sum, value) => sum + value, 0) / knownLatency.length : null,
        rendererUsage: Object.fromEntries(rendererModes),
        knownTotalTokens: knownTokens.length ? knownTokens.reduce((sum, value) => sum + value, 0) : null,
        knownTokenRecords: knownTokens.length,
        unknownTokenRecords: tokenValues.length - knownTokens.length,
        unknownUsageRuns,
      },
    };
  }

  async batchRuns(principal: AuthPrincipal, id: string, offset: number, limit: number) {
    const batch = await this.prisma.agentEvaluationBatch.findFirst({ where: { id, tenantId: principal.tenantId, userId: principal.userId }, select: { id: true } });
    if (!batch) return null;
    const [runs, total] = await Promise.all([
      this.prisma.agentEvaluationRun.findMany({ where: { batchId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: offset, take: limit }),
      this.prisma.agentEvaluationRun.count({ where: { batchId: id } }),
    ]);
    return { runs, total, offset, limit };
  }

  async cancel(principal: AuthPrincipal, id: string) {
    const where = { id, tenantId: principal.tenantId, userId: principal.userId };
    const batch = await this.prisma.agentEvaluationBatch.findFirst({ where });
    if (!batch) return null;
    if (batch.status === AgentEvaluationBatchStatus.PENDING) {
      await this.prisma.agentEvaluationBatch.updateMany({ where: { ...where, status: AgentEvaluationBatchStatus.PENDING }, data: { status: AgentEvaluationBatchStatus.CANCELLED, finishedAt: new Date() } });
    } else if (batch.status === AgentEvaluationBatchStatus.RUNNING) {
      await this.prisma.agentEvaluationBatch.updateMany({ where: { ...where, status: AgentEvaluationBatchStatus.RUNNING }, data: { cancelRequestedAt: new Date() } });
    }
    return this.prisma.agentEvaluationBatch.findFirst({ where });
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = new Date();
      const candidate = await this.prisma.agentEvaluationBatch.findFirst({
        where: { OR: [{ status: AgentEvaluationBatchStatus.PENDING }, { status: AgentEvaluationBatchStatus.RUNNING, leaseUntil: { lt: now } }] },
        orderBy: { createdAt: 'asc' },
      });
      if (!candidate) return;
      const claimed = await this.prisma.agentEvaluationBatch.updateMany({
        where: { id: candidate.id, OR: [{ status: AgentEvaluationBatchStatus.PENDING }, { status: AgentEvaluationBatchStatus.RUNNING, leaseUntil: { lt: now } }] },
        data: { status: AgentEvaluationBatchStatus.RUNNING, workerId: this.workerId, leaseUntil: new Date(Date.now() + leaseMs), startedAt: candidate.startedAt ?? now },
      });
      if (claimed.count) await this.process(candidate.id, candidate.tenantId, candidate.userId);
    } finally {
      this.polling = false;
    }
  }

  private async process(batchId: string, tenantId: string, userId: string) {
    const heartbeat = setInterval(() => void this.prisma.agentEvaluationBatch.updateMany({
      where: { id: batchId, workerId: this.workerId, status: AgentEvaluationBatchStatus.RUNNING },
      data: { leaseUntil: new Date(Date.now() + leaseMs) },
    }).catch(() => undefined), 15_000);
    heartbeat.unref();
    try {
      const batch = await this.prisma.agentEvaluationBatch.findUnique({ where: { id: batchId } });
      if (!batch) return;
      const saved = await this.prisma.agentEvaluationRun.findMany({ where: { batchId }, select: { result: true } });
      const alreadySuccessful = saved.filter((run) => (run.result as JsonObject)?.executionStatus === 'completed').length;
      await this.prisma.agentEvaluationBatch.update({ where: { id: batchId }, data: {
        completedExecutions: saved.length,
        successfulExecutions: alreadySuccessful,
        failedExecutions: saved.length - alreadySuccessful,
      } });
      const cases = await this.prisma.agentEvaluationCase.findMany({ where: { id: { in: batch.caseIds }, tenantId, userId } });
      const byId = new Map(cases.map((item) => [item.id, item]));
      const principal: AuthPrincipal = { tenantId, userId, authMethod: 'jwt' };
      for (const caseId of batch.caseIds) {
        const testCase = byId.get(caseId);
        if (!testCase) throw new Error('EVALUATION_BATCH_CASE_MISSING');
        for (let attempt = 1; attempt <= batch.repeatCount; attempt++) {
          const current = await this.prisma.agentEvaluationBatch.findUnique({ where: { id: batchId }, select: { status: true, cancelRequestedAt: true } });
          if (!current || current.status !== AgentEvaluationBatchStatus.RUNNING || current.cancelRequestedAt) {
            await this.prisma.agentEvaluationBatch.updateMany({ where: { id: batchId, workerId: this.workerId, status: AgentEvaluationBatchStatus.RUNNING }, data: { status: AgentEvaluationBatchStatus.CANCELLED, finishedAt: new Date(), workerId: null, leaseUntil: null } });
            return;
          }
          const existing = await this.prisma.agentEvaluationRun.findUnique({ where: { batchId_caseId_attemptNumber: { batchId, caseId, attemptNumber: attempt } }, select: { id: true } });
          if (existing) continue;
          await this.prisma.agentEvaluationBatch.updateMany({ where: { id: batchId, workerId: this.workerId }, data: { currentCaseId: caseId, currentAttempt: attempt, leaseUntil: new Date(Date.now() + leaseMs) } });
          const run = await this.executeCase(testCase, principal, batchId, attempt);
          const success = (run.result as JsonObject)?.executionStatus === 'completed';
          await this.prisma.agentEvaluationBatch.update({ where: { id: batchId }, data: {
            completedExecutions: { increment: 1 },
            ...(success ? { successfulExecutions: { increment: 1 } } : { failedExecutions: { increment: 1 } }),
          } });
        }
      }
      const finishedAt = new Date();
      const completed = await this.prisma.agentEvaluationBatch.updateMany({
        where: { id: batchId, workerId: this.workerId, status: AgentEvaluationBatchStatus.RUNNING, cancelRequestedAt: null },
        data: { status: AgentEvaluationBatchStatus.COMPLETED, finishedAt,
          currentCaseId: null, currentAttempt: null, workerId: null, leaseUntil: null },
      });
      if (!completed.count) await this.prisma.agentEvaluationBatch.updateMany({
        where: { id: batchId, workerId: this.workerId, status: AgentEvaluationBatchStatus.RUNNING, cancelRequestedAt: { not: null } },
        data: { status: AgentEvaluationBatchStatus.CANCELLED, finishedAt,
          currentCaseId: null, currentAttempt: null, workerId: null, leaseUntil: null },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientInitializationError)) {
        await this.prisma.agentEvaluationBatch.updateMany({ where: { id: batchId, workerId: this.workerId, status: AgentEvaluationBatchStatus.RUNNING },
          data: { status: AgentEvaluationBatchStatus.FAILED,
            failureCode: error instanceof Error && error.message === 'EVALUATION_BATCH_CASE_MISSING' ? error.message : 'EVALUATION_BATCH_FAILED',
            finishedAt: new Date(), workerId: null, leaseUntil: null } });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
