import { BackendTools } from './tools/backend-tools.js';
import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { TypegraphModule } from '../typegraph/typegraph.module.js';
import { AgentController } from './agent.controller.js';
import { AgentService } from './agent.service.js';
import { ConversationContextService } from './conversation/conversation-context.service.js';
import { UserMemoryService } from './conversation/user-memory.service.js';
import { CustomToolsController } from './custom-tools.controller.js';
import { SemanticAnalyticsService } from './semantic/semantic-analytics.service.js';
import { AtomicSqlAnalyticsService } from './semantic/atomic-sql-analytics.service.js';
@Module({
  imports: [DocumentsModule, TypegraphModule],
  controllers: [AgentController, CustomToolsController],
  providers: [AgentService, BackendTools, ConversationContextService, UserMemoryService, SemanticAnalyticsService, AtomicSqlAnalyticsService],
  exports: [BackendTools],
})
export class AgentModule {}
