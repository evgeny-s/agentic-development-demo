import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module.js';
import { GithubModule } from '../github/github.module.js';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { WorkspaceModule } from '../workspace/workspace.module.js';
import { TelegramService } from './telegram.service.js';

@Module({
  imports: [AgentModule, GithubModule, PipelineModule, WorkspaceModule],
  providers: [TelegramService],
})
export class TelegramModule {}
