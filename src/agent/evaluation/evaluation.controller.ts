import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { ApiAuthGuard } from '../../auth/api-auth.guard.js';
import { CurrentPrincipal } from '../../auth/current-principal.decorator.js';
import { InstallationOwnerOnly } from '../../auth/installation-owner.decorator.js';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AgentService } from '../agent.service.js';

const caseSchema = z.object({ title: z.string().trim().min(1).max(120), suite: z.string().trim().min(1).max(120), question: z.string().trim().min(1).max(6000), expected: z.string().max(60000), capability: z.enum(['sql', 'rag']) });
const reviewSchema = z.object({ verdict: z.enum(['correct', 'partial', 'incorrect', 'pending']), notes: z.string().max(4000).default('') });
function scope(p: AuthPrincipal) { return { tenantId: p.tenantId, userId: p.userId }; }
function uuid(id: string) { if (!z.uuid().safeParse(id).success) throw new BadRequestException('INVALID_EVALUATION_ID'); return id; }

@Controller('api/evaluation')
@UseGuards(ApiAuthGuard)
export class EvaluationController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService, @Inject(AgentService) private readonly agent: AgentService) {}

  @Get('cases')
  @InstallationOwnerOnly()
  cases(@CurrentPrincipal() p: AuthPrincipal) {
    return this.prisma.agentEvaluationCase.findMany({ where: scope(p), orderBy: { createdAt: 'desc' }, take: 100 });
  }

  @Post('cases')
  @InstallationOwnerOnly()
  create(@Body() body: unknown, @CurrentPrincipal() p: AuthPrincipal) {
    const parsed = caseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('INVALID_EVALUATION_CASE');
    return this.prisma.agentEvaluationCase.create({ data: { ...scope(p), ...parsed.data } });
  }

  @Get('runs')
  @InstallationOwnerOnly()
  runs(@CurrentPrincipal() p: AuthPrincipal) {
    return this.prisma.agentEvaluationRun.findMany({ where: scope(p), orderBy: { createdAt: 'desc' }, take: 100 });
  }

  @Post('cases/:id/run')
  @InstallationOwnerOnly()
  async run(@Param('id') id: string, @CurrentPrincipal() p: AuthPrincipal) {
    const c = await this.prisma.agentEvaluationCase.findFirst({ where: { id: uuid(id), ...scope(p) } });
    if (!c) throw new NotFoundException('EVALUATION_CASE_NOT_FOUND');
    const start = Date.now();
    let result: Prisma.InputJsonValue;
    const diagnostics: Record<string, unknown>[] = [];
    let omittedDiagnostics = 0;
    const captureDiagnostic = (event: Record<string, unknown>) => {
      if (diagnostics.length < 100) diagnostics.push(event);
      else omittedDiagnostics++;
    };
    const savedDiagnostics = () => omittedDiagnostics
      ? [...diagnostics.slice(0, 99), { event: 'diagnostics_truncated', omittedEvents: omittedDiagnostics }]
      : diagnostics;
    try {
      const actual = await this.agent.test(
        c.question,
        { sqlAnalytics: c.capability === 'sql', rag: c.capability === 'rag', mcp: false, customTools: false },
        p,
        captureDiagnostic,
      );
      const usage = await this.prisma.llmUsage.findMany({ where: { ...scope(p), conversationId: actual.conversationId }, select: { role: true, provider: true, modelId: true, inputTokens: true, outputTokens: true, totalTokens: true, status: true } });
      result = JSON.parse(JSON.stringify({ ...actual, usage, diagnostics: savedDiagnostics() }));
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error &&
        typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.code)
        ? error.code
        : 'EVALUATION_EXECUTION_FAILED';
      captureDiagnostic({ event: 'evaluation_execution_failed', errorCode: code,
        failureType: error instanceof Error ? error.name : 'unknown' });
      result = JSON.parse(JSON.stringify({ outcome: 'failure', error: code,
        timing: { totalMs: Date.now() - start }, diagnostics: savedDiagnostics() }));
    }
    return this.prisma.agentEvaluationRun.create({ data: { ...scope(p), caseId: c.id, snapshot: { title: c.title, suite: c.suite, question: c.question, expected: c.expected, capability: c.capability }, result } });
  }

  @Patch('runs/:id/review')
  @InstallationOwnerOnly()
  async review(@Param('id') id: string, @Body() body: unknown, @CurrentPrincipal() p: AuthPrincipal) {
    const parsed = reviewSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('INVALID_EVALUATION_REVIEW');
    const updated = await this.prisma.agentEvaluationRun.updateMany({ where: { id: uuid(id), ...scope(p) }, data: parsed.data });
    if (!updated.count) throw new NotFoundException('EVALUATION_RUN_NOT_FOUND');
    return { ok: true };
  }
}
