import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { AgentEvaluationBatchStatus } from '@prisma/client';
import { z } from 'zod';
import { ApiAuthGuard } from '../../auth/api-auth.guard.js';
import { CurrentPrincipal } from '../../auth/current-principal.decorator.js';
import { InstallationOwnerOnly } from '../../auth/installation-owner.decorator.js';
import type { AuthPrincipal } from '../../auth/auth.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { EVALUATION_MAX_CASES_PER_BATCH, EVALUATION_REPEAT_COUNTS } from './evaluation.constants.js';
import { EvaluationService } from './evaluation.service.js';

const caseSchema = z.object({ title: z.string().trim().min(1).max(120), suite: z.string().trim().min(1).max(120), question: z.string().trim().min(1).max(6000), expected: z.string().max(60000), capability: z.enum(['sql', 'rag']) });
const reviewSchema = z.object({ verdict: z.enum(['correct', 'partial', 'incorrect', 'pending']), notes: z.string().max(4000).default('') });
const repeatCountSchema = z.number().int().refine((value) => EVALUATION_REPEAT_COUNTS.some((allowed) => allowed === value));
const batchSchema = z.discriminatedUnion('selection', [
  z.object({ selection: z.literal('all'), repeatCount: repeatCountSchema }),
  z.object({ selection: z.literal('selected'), caseIds: z.array(z.uuid()).min(1).max(EVALUATION_MAX_CASES_PER_BATCH).refine((ids) => new Set(ids).size === ids.length), repeatCount: repeatCountSchema }),
  z.object({ selection: z.literal('suite'), suite: z.string().trim().min(1).max(120), repeatCount: repeatCountSchema }),
]);
function scope(p: AuthPrincipal) { return { tenantId: p.tenantId, userId: p.userId }; }
function uuid(id: string) { if (!z.uuid().safeParse(id).success) throw new BadRequestException('INVALID_EVALUATION_ID'); return id; }

@Controller('api/evaluation')
@UseGuards(ApiAuthGuard)
export class EvaluationController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService, @Inject(EvaluationService) private readonly evaluation: EvaluationService) {}

  @Get('cases')
  @InstallationOwnerOnly()
  cases(@CurrentPrincipal() p: AuthPrincipal) {
    return this.prisma.agentEvaluationCase.findMany({ where: scope(p), orderBy: { createdAt: 'desc' }, take: EVALUATION_MAX_CASES_PER_BATCH });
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
    const testCase = await this.prisma.agentEvaluationCase.findFirst({ where: { id: uuid(id), ...scope(p) } });
    if (!testCase) throw new NotFoundException('EVALUATION_CASE_NOT_FOUND');
    return this.evaluation.executeCase(testCase, p);
  }

  @Post('batches')
  @InstallationOwnerOnly()
  async createBatch(@Body() body: unknown, @CurrentPrincipal() p: AuthPrincipal) {
    const parsed = batchSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('INVALID_EVALUATION_BATCH');
    const choice = parsed.data;
    const selected = choice.selection === 'all' ? { mode: 'all' as const }
      : choice.selection === 'suite' ? { mode: 'suite' as const, suite: choice.suite }
        : { mode: 'selected' as const, caseIds: choice.caseIds };
    return this.evaluation.createBatch(p, selected, choice.repeatCount);
  }

  @Get('batches')
  @InstallationOwnerOnly()
  batches(@CurrentPrincipal() p: AuthPrincipal, @Query('status') status?: string) {
    if (status && !Object.values(AgentEvaluationBatchStatus).includes(status as AgentEvaluationBatchStatus))
      throw new BadRequestException('INVALID_EVALUATION_BATCH_STATUS');
    return this.evaluation.listBatches(p, status as AgentEvaluationBatchStatus | undefined);
  }

  @Get('batches/:id')
  @InstallationOwnerOnly()
  async batch(@Param('id') id: string, @CurrentPrincipal() p: AuthPrincipal) {
    const result = await this.evaluation.batch(p, uuid(id));
    if (!result) throw new NotFoundException('EVALUATION_BATCH_NOT_FOUND');
    return result;
  }

  @Get('batches/:id/runs')
  @InstallationOwnerOnly()
  async batchRuns(@Param('id') id: string, @Query('offset') offset = '0', @Query('limit') limit = '50', @CurrentPrincipal() p: AuthPrincipal) {
    const parsedOffset = Number(offset);
    const parsedLimit = Number(limit);
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || !Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100)
      throw new BadRequestException('INVALID_EVALUATION_BATCH_PAGE');
    const result = await this.evaluation.batchRuns(p, uuid(id), parsedOffset, parsedLimit);
    if (!result) throw new NotFoundException('EVALUATION_BATCH_NOT_FOUND');
    return result;
  }

  @Post('batches/:id/cancel')
  @InstallationOwnerOnly()
  async cancelBatch(@Param('id') id: string, @CurrentPrincipal() p: AuthPrincipal) {
    const result = await this.evaluation.cancel(p, uuid(id));
    if (!result) throw new NotFoundException('EVALUATION_BATCH_NOT_FOUND');
    return result;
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
