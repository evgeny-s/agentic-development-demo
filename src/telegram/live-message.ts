import { Logger } from '@nestjs/common';
import { type Api, GrammyError } from 'grammy';
import type { StreamEvent } from '../shared/types.js';

const TELEGRAM_LIMIT = 4000;
const EDIT_THROTTLE_MS = 1500;

type ToolEntry = { id: string; name: string; input: string; ok?: boolean };

export class LiveMessage {
  private tools: ToolEntry[] = [];
  private text = '';
  private lastRendered = '';
  private editTimer: NodeJS.Timeout | null = null;
  private finished = false;
  private meta?: string;
  private sessionId?: string;

  constructor(
    private readonly api: Api,
    private readonly chatId: number,
    private readonly msgId: number,
    private readonly logger: Logger,
  ) {}

  feed(ev: StreamEvent): void {
    switch (ev.kind) {
      case 'start':
        this.sessionId = ev.sessionId;
        break;
      case 'tool_use':
        this.tools.push({
          id: ev.id,
          name: ev.name,
          input: toolInputPreview(ev.name, ev.input),
        });
        this.scheduleEdit();
        break;
      case 'tool_result': {
        const t = this.tools.find((x) => x.id === ev.toolUseId);
        if (t) t.ok = ev.ok;
        this.scheduleEdit();
        break;
      }
      case 'text':
        this.text += ev.text;
        this.scheduleEdit();
        break;
      case 'done':
        if (ev.sessionId) this.sessionId = ev.sessionId;
        this.text = ev.text || this.text;
        this.meta =
          `session ${ev.sessionId?.slice(0, 8) ?? '?'}` +
          (ev.costUsd !== undefined ? ` · $${ev.costUsd.toFixed(4)}` : '') +
          (ev.durationMs !== undefined
            ? ` · ${(ev.durationMs / 1000).toFixed(1)}s`
            : '');
        break;
      case 'error':
        this.text = `❌ ${ev.message}\n\n${this.text}`;
        break;
    }
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  getText(): string {
    return this.text.trim();
  }

  private scheduleEdit() {
    if (this.editTimer) return;
    this.editTimer = setTimeout(async () => {
      this.editTimer = null;
      await this.flushEdit();
    }, EDIT_THROTTLE_MS);
  }

  private renderLive(): string {
    const lines: string[] = [];
    for (const t of this.tools) {
      const mark = t.ok === undefined ? '⏳' : t.ok ? '✅' : '❌';
      lines.push(
        `${mark} ${t.name}${t.input ? ` ${t.input}` : ''}`.slice(0, 200),
      );
    }
    if (!this.finished) lines.push(lines.length ? '…' : '⏳ Thinking…');
    const preview = this.text.slice(-1500);
    if (preview) lines.push('', preview);
    if (this.meta) lines.push('', `— ${this.meta}`);
    return lines.join('\n').slice(-TELEGRAM_LIMIT);
  }

  private async flushEdit() {
    const rendered = this.renderLive();
    if (rendered === this.lastRendered) return;
    this.lastRendered = rendered;
    try {
      await this.api.editMessageText(this.chatId, this.msgId, rendered);
    } catch (err) {
      if (err instanceof GrammyError && err.error_code !== 400) {
        this.logger.error(`edit: ${err.description}`);
      }
    }
  }

  async finalize(): Promise<void> {
    this.finished = true;
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }
    const trace = this.tools
      .map((t) =>
        `${t.ok === undefined ? '⏳' : t.ok ? '✅' : '❌'} ${t.name}${t.input ? ` ${t.input}` : ''}`.slice(
          0,
          200,
        ),
      )
      .join('\n');
    const final =
      (trace || '✅ Done') + (this.meta ? `\n\n— ${this.meta}` : '');
    try {
      await this.api.editMessageText(this.chatId, this.msgId, final);
    } catch {
      /* ignore */
    }
  }

  async sendFullText(): Promise<void> {
    const t = this.text.trim();
    if (!t) return;
    for (const part of chunk(t)) {
      await this.api.sendMessage(this.chatId, part);
    }
  }
}

function toolInputPreview(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  if (name === 'Bash' && typeof o.command === 'string')
    return String(o.command);
  if (typeof o.file_path === 'string') return String(o.file_path);
  if (typeof o.path === 'string') return String(o.path);
  if (typeof o.pattern === 'string') return String(o.pattern);
  if (typeof o.url === 'string') return String(o.url);
  if (typeof o.query === 'string') return String(o.query);
  if (typeof o.prompt === 'string') return String(o.prompt).slice(0, 80);
  return JSON.stringify(input).slice(0, 80);
}

function chunk(text: string, size = TELEGRAM_LIMIT): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}
