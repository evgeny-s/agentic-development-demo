import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module.js';
import { GithubModule } from '../github/github.module.js';
import { PipelineService } from './pipeline.service.js';

@Module({
  imports: [AgentModule, GithubModule],
  providers: [PipelineService],
  exports: [PipelineService],
})
export class PipelineModule {}
