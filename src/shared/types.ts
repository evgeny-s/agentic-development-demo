export type StreamEvent =
  | { kind: 'start'; sessionId: string }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; ok: boolean; preview: string }
  | { kind: 'text'; text: string }
  | {
      kind: 'done';
      sessionId?: string;
      costUsd?: number;
      durationMs?: number;
      text: string;
    }
  | { kind: 'error'; message: string };

export type AskArgs = {
  prompt: string;
  sessionId?: string;
  cwd?: string;
  systemPrompt?: string;
  env?: Record<string, string | undefined>;
  abortController?: AbortController;
};

export type AskResult = {
  text: string;
  sessionId?: string;
  costUsd?: number;
  durationMs?: number;
};

export type AgentRole = 'groom' | 'dev' | 'review';
