import { Module } from '@nestjs/common';
import { AgentService } from './agent.service.js';
import {
  ChatSessionStore,
  ChatSettingsStore,
  TicketSessionStore,
} from './session-store.service.js';

@Module({
  providers: [
    AgentService,
    ChatSessionStore,
    TicketSessionStore,
    ChatSettingsStore,
  ],
  exports: [
    AgentService,
    ChatSessionStore,
    TicketSessionStore,
    ChatSettingsStore,
  ],
})
export class AgentModule {}
