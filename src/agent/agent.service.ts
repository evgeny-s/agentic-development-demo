import { Injectable, Logger } from '@nestjs/common';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import type { AskArgs, AskResult, StreamEvent } from '../shared/types.js';

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);

  private buildOptions(args: AskArgs): Options {
    const options: Options = {
      model: 'claude-opus-4-7',
      permissionMode: 'bypassPermissions',
    };
    if (args.sessionId) options.resume = args.sessionId;
    if (args.cwd) options.cwd = args.cwd;
    if (args.systemPrompt)
      options.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: args.systemPrompt,
      };
    if (args.env) options.env = { ...process.env, ...args.env };
    if (args.abortController) options.abortController = args.abortController;
    return options;
  }

  async ask(args: AskArgs): Promise<AskResult> {
    const response = query({
      prompt: args.prompt,
      options: this.buildOptions(args),
    });
    let text = '';
    let sessionId: string | undefined;
    let costUsd: number | undefined;
    let durationMs: number | undefined;

    for await (const message of response) {
      if (message.type === 'assistant') {
        for (const block of message.message.content) {
          if (block.type === 'text') text += block.text;
        }
      } else if (message.type === 'result') {
        sessionId = message.session_id;
        costUsd = message.total_cost_usd;
        durationMs = message.duration_ms;
        if (message.subtype !== 'success')
          throw new Error(`agent failed: ${message.subtype}`);
      }
    }

    return { text, sessionId, costUsd, durationMs };
  }

  async *askStream(args: AskArgs): AsyncGenerator<StreamEvent> {
    const response = query({
      prompt: args.prompt,
      options: this.buildOptions(args),
    });
    let collectedText = '';
    let finalSessionId: string | undefined;

    try {
      for await (const message of response) {
        if (message.type === 'system' && message.subtype === 'init') {
          finalSessionId = message.session_id;
          yield { kind: 'start', sessionId: message.session_id };
        } else if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text') {
              collectedText += block.text;
              yield { kind: 'text', text: block.text };
            } else if (block.type === 'tool_use') {
              this.logger.log(
                `tool ${block.name} ${this.toolPreview(block.input).slice(0, 120)}`,
              );
              yield {
                kind: 'tool_use',
                id: block.id,
                name: block.name,
                input: block.input,
              };
            }
          }
        } else if (message.type === 'user') {
          const content = message.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                block &&
                typeof block === 'object' &&
                'type' in block &&
                block.type === 'tool_result'
              ) {
                const b = block as {
                  tool_use_id: string;
                  is_error?: boolean;
                  content?: unknown;
                };
                yield {
                  kind: 'tool_result',
                  toolUseId: b.tool_use_id,
                  ok: !b.is_error,
                  preview: this.previewToolResult(b.content),
                };
              }
            }
          }
        } else if (message.type === 'result') {
          finalSessionId = message.session_id;
          if (message.subtype !== 'success') {
            yield { kind: 'error', message: message.subtype };
            return;
          }
          yield {
            kind: 'done',
            sessionId: message.session_id,
            costUsd: message.total_cost_usd,
            durationMs: message.duration_ms,
            text: collectedText,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`askStream failed: ${msg}`);
      yield { kind: 'error', message: msg };
      if (finalSessionId)
        yield { kind: 'done', sessionId: finalSessionId, text: collectedText };
    }
  }

  private toolPreview(input: unknown): string {
    if (!input || typeof input !== 'object') return '';
    const o = input as Record<string, unknown>;
    if (typeof o.command === 'string') return o.command;
    if (typeof o.file_path === 'string') return o.file_path;
    if (typeof o.path === 'string') return o.path;
    if (typeof o.pattern === 'string') return o.pattern;
    if (typeof o.url === 'string') return o.url;
    if (typeof o.query === 'string') return o.query;
    return JSON.stringify(input);
  }

  private previewToolResult(content: unknown): string {
    if (typeof content === 'string') return content.slice(0, 300);
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (
          c &&
          typeof c === 'object' &&
          'type' in c &&
          c.type === 'text' &&
          typeof (c as { text?: unknown }).text === 'string'
        ) {
          parts.push((c as { text: string }).text);
        }
      }
      return parts.join('\n').slice(0, 300);
    }
    return '';
  }
}
