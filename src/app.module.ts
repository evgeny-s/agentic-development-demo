import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AgentModule } from './agent/agent.module.js';
import { GithubModule } from './github/github.module.js';
import { PipelineModule } from './pipeline/pipeline.module.js';
import { TelegramModule } from './telegram/telegram.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    AgentModule,
    GithubModule,
    PipelineModule,
    TelegramModule,
  ],
})
export class AppModule {}
