import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import fs from 'node:fs/promises';
import path from 'node:path';

type Store<V> = Record<string, V>;

@Injectable()
export abstract class FileStore<V> implements OnModuleInit {
  protected data: Store<V> = {};
  private writePromise: Promise<void> = Promise.resolve();
  protected abstract file(): string;
  private readonly logger = new Logger(this.constructor.name);

  async onModuleInit() {
    try {
      const raw = await fs.readFile(this.file(), 'utf8');
      this.data = JSON.parse(raw) as Store<V>;
      this.logger.log(
        `loaded ${Object.keys(this.data).length} entries from ${this.file()}`,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.data = {};
    }
  }

  get(key: string | number): V | undefined {
    return this.data[String(key)];
  }

  entries(): Array<[string, V]> {
    return Object.entries(this.data);
  }

  set(key: string | number, value: V): Promise<void> {
    this.data[String(key)] = value;
    return this.persist();
  }

  clear(key: string | number): Promise<void> {
    delete this.data[String(key)];
    return this.persist();
  }

  async update(
    key: string | number,
    fn: (prev: V | undefined) => V,
  ): Promise<V> {
    const next = fn(this.get(key));
    await this.set(key, next);
    return next;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writePromise = this.writePromise.then(async () => {
      await fs.mkdir(path.dirname(this.file()), { recursive: true });
      await fs.writeFile(this.file(), snapshot);
    });
    return this.writePromise;
  }
}

@Injectable()
export class ChatSessionStore extends FileStore<string> {
  protected file() {
    return (
      process.env.CHAT_SESSIONS_FILE ??
      path.join(process.cwd(), 'data/sessions.json')
    );
  }
}

@Injectable()
export class TicketSessionStore extends FileStore<string> {
  protected file() {
    return (
      process.env.TICKET_SESSIONS_FILE ??
      path.join(process.cwd(), 'data/ticket-sessions.json')
    );
  }
}

export type PipelineState = {
  issueNumber: number;
  stage:
    | 'dev'
    | 'review'
    | 'fix'
    | 're-review'
    | 'ci-check'
    | 'ci-fix'
    | 'awaiting_approve';
  prNumber?: number;
  fixAttempts?: number;
  ciFixAttempts?: number;
  lastDecision?: string;
};

export type ChatSettings = {
  target?: string;
  autoApprove?: boolean;
  pipelineActive?: boolean;
  pipelineState?: PipelineState;
};

@Injectable()
export class ChatSettingsStore extends FileStore<ChatSettings> {
  protected file() {
    return (
      process.env.CHAT_SETTINGS_FILE ??
      path.join(process.cwd(), 'data/chat-settings.json')
    );
  }

  patch(chatId: number | string, patch: Partial<ChatSettings>): Promise<ChatSettings> {
    return this.update(chatId, (prev) => ({ ...(prev ?? {}), ...patch }));
  }
}
