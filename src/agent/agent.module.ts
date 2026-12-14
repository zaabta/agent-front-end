import { EvaluationController } from './evaluation/evaluation.controller.js';
import { BackendTools } from './tools/backend-tools.js';
import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { TypegraphModule } from '../typegraph/typegraph.module.js';
import { AgentController } from './agent.controller.js';
import { AgentService } from './agent.service.js';
import { ConversationContextService } from './conversation/conversation-context.service.js';
import { UserMemoryService } from './conversation/user-memory.service.js';
import { CustomToolsController } from './custom-tools.controller.js';
import { AtomicSqlAnalyticsService } from './semantic/atomic-sql-analytics.service.js';
import { EvaluationService } from './evaluation/evaluation.service.js';
@Module({
  imports: [DocumentsModule, TypegraphModule],
  controllers: [AgentController, CustomToolsController, EvaluationController],
  providers: [AgentService, BackendTools, ConversationContextService, UserMemoryService, AtomicSqlAnalyticsService, EvaluationService],
  exports: [BackendTools],
})
export class AgentModule {}
