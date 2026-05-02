import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import fs from 'node:fs';
import {
  Bot,
  GrammyError,
  HttpError,
  Keyboard,
  type Api,
  type Context,
} from 'grammy';
import { AgentService } from '../agent/agent.service.js';
import {
  ChatSessionStore,
  ChatSettingsStore,
  TicketSessionStore,
} from '../agent/session-store.service.js';
import { PipelineService } from '../pipeline/pipeline.service.js';
import { GithubService } from '../github/github.service.js';
import {
  DEV_FIX_PROMPT,
  GROOM_PROMPT,
  REVIEW_PROMPT,
} from '../pipeline/prompts.js';
import { WorkspaceService } from '../workspace/workspace.service.js';
import { LiveMessage } from './live-message.js';

@Injectable()
export class TelegramService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramService.name);
  private bot?: Bot;
  private allowed = new Set<string>();
  private activeTarget = new Map<number, string>(); // chatId → repoCwd
  private autoApprove = new Map<number, boolean>(); // chatId → auto-merge on APPROVED

  constructor(
    private readonly config: ConfigService,
    private readonly agent: AgentService,
    private readonly sessions: ChatSessionStore,
    private readonly ticketSessions: TicketSessionStore,
    private readonly chatSettings: ChatSettingsStore,
    private readonly pipeline: PipelineService,
    private readonly github: GithubService,
    private readonly workspace: WorkspaceService,
  ) {}

  async onModuleInit() {
    const token = this.config.get<string>('TELEGRAM_BOT_TOKEN');
    if (!token) {
      this.logger.warn('TELEGRAM_BOT_TOKEN not set — bot disabled');
      return;
    }
    this.allowed = new Set(
      (this.config.get<string>('TELEGRAM_ALLOWED_CHAT_IDS') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );

    const bot = new Bot(token);
    this.bot = bot;
    this.wireCommands(bot);

    this.restoreSettings();

    bot.catch((err) => {
      const e = err.error;
      if (e instanceof GrammyError)
        this.logger.error(`grammy: ${e.description}`);
      else if (e instanceof HttpError)
        this.logger.error(`telegram-net: ${e.message}`);
      else this.logger.error(`bot: ${String(e)}`);
    });

    this.logger.log(
      `starting bot; allowed=${[...this.allowed].join(',') || '(none)'}`,
    );
    void bot.start({
      onStart: async (me) => {
        this.logger.log(`connected as @${me.username}`);
        await this.registerCommands(bot);
        await this.resumePipelineIfNeeded(bot);
      },
    });
  }

  private async registerCommands(bot: Bot) {
    try {
      await bot.api.setMyCommands([
        { command: 'help', description: 'Show all commands' },
        { command: 'status', description: 'Pipeline state' },
        { command: 'target', description: 'Pick target repo (owner/repo or path)' },
        { command: 'groom', description: 'Ticket grooming mode' },
        { command: 'new', description: 'Reset grooming session' },
        { command: 'run', description: 'Start the pipeline' },
        { command: 'stop', description: 'Stop pipeline after the current step' },
        { command: 'force_stop', description: 'Force stop — kill the current step now' },
        { command: 'approve', description: 'Confirm approve-gate → merge' },
        { command: 'reject', description: 'Reject approve-gate' },
        { command: 'auto', description: 'Auto-merge on|off' },
        { command: 'review', description: 'Review <PR>' },
        { command: 'fix', description: 'Fix <PR> based on review comments' },
        { command: 'merge', description: 'Merge <PR>' },
      ]);
    } catch (err) {
      this.logger.warn(
        `setMyCommands: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private restoreSettings() {
    for (const [chatIdStr, settings] of this.chatSettings.entries()) {
      const chatId = Number(chatIdStr);
      if (settings.target) this.activeTarget.set(chatId, settings.target);
      if (settings.autoApprove !== undefined)
        this.autoApprove.set(chatId, settings.autoApprove);
    }
    this.logger.log(
      `restored settings for ${this.activeTarget.size} chat(s)`,
    );
  }

  private async resumePipelineIfNeeded(bot: Bot) {
    for (const [chatIdStr, settings] of this.chatSettings.entries()) {
      if (!settings.pipelineActive || !settings.target) continue;
      const chatId = Number(chatIdStr);
      if (this.pipeline.isRunning()) {
        this.logger.warn(
          `multiple chats marked pipelineActive; skipping chat ${chatId}`,
        );
        continue;
      }
      this.logger.log(
        `auto-resuming pipeline for chat ${chatId} target=${settings.target}`,
      );
      try {
        await bot.api.sendMessage(
          chatId,
          `🔄 Auto-resuming pipeline after restart (${settings.target}${settings.autoApprove ? ', auto-merge on' : ''}). /stop to stop.`,
        );
        if (settings.pipelineState) {
          await bot.api.sendMessage(
            chatId,
            `   ↳ resuming issue #${settings.pipelineState.issueNumber} from stage "${settings.pipelineState.stage}"${settings.pipelineState.prNumber ? ` (PR #${settings.pipelineState.prNumber})` : ''}`,
          );
        }
        void this.runPipelineForChat(bot.api, chatId, settings.target, {
          autoApprove: settings.autoApprove,
          initialState: settings.pipelineState,
        });
      } catch (err) {
        this.logger.error(
          `resume failed for chat ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async onModuleDestroy() {
    if (this.bot) await this.bot.stop();
  }

  private authorized(chatId: number | string): boolean {
    return this.allowed.has(String(chatId));
  }

  private helpText(): string {
    return [
      '<b>Project setup</b>',
      '/target &lt;owner/repo|path&gt; — pick target repo (clones if missing)',
      '/target — show current target',
      '/status — pipeline state and settings',
      '/help — this help',
      '',
      '<b>Grooming (/groom chat mode)</b>',
      '/groom — enter grooming mode',
      '/new — reset grooming session',
      '',
      '<b>Pipeline (automatic loop over ready issues)</b>',
      '/run — start the long-running pipeline',
      '/stop — stop after the current step',
      '/force_stop — kill the current step now',
      '/approve — confirm current approve-gate → merge',
      '/reject — reject current approve-gate',
      '/auto on|off — auto-merge on APPROVED without an approve-gate',
      '',
      '<b>Ad-hoc (outside the pipeline, on any PR)</b>',
      '/review &lt;PR&gt; — run reviewer on a specific PR',
      '/fix &lt;PR&gt; — dev reads review comments and fixes them',
      '/merge &lt;PR&gt; — merge a PR',
    ].join('\n');
  }

  private mainKeyboard() {
    return new Keyboard()
      .text('📖 Help')
      .text('📊 Status')
      .text('🚀 Run')
      .text('🛑 Stop')
      .resized()
      .persistent();
  }

  private async sendHelp(ctx: Context) {
    await ctx.reply(this.helpText(), {
      parse_mode: 'HTML',
      reply_markup: this.mainKeyboard(),
    });
  }

  private async sendStatus(ctx: Context) {
    const running = this.pipeline.isRunning();
    const target = this.activeTarget.get(ctx.chat!.id);
    const sid = this.sessions.get(ctx.chat!.id);
    const auto = this.autoApprove.get(ctx.chat!.id) ?? false;
    const settings = this.chatSettings.get(ctx.chat!.id);
    const stage = settings?.pipelineState?.stage;
    await ctx.reply(
      `pipeline: ${running ? 'running' : 'idle'}${stage ? ` (stage=${stage}, issue=#${settings.pipelineState?.issueNumber})` : ''}\n` +
        `target: ${target ?? '(not set)'}\n` +
        `auto-merge: ${auto ? 'on' : 'off'}\n` +
        `groom session: ${sid ? sid.slice(0, 8) : '(new)'}`,
    );
  }

  private wireCommands(bot: Bot) {
    bot.command('start', async (ctx) => {
      const greeting = this.authorized(ctx.chat.id)
        ? 'Type /help or tap a button below.'
        : 'Add this chat_id to TELEGRAM_ALLOWED_CHAT_IDS and restart.';
      await ctx.reply(`Hi. chat_id: ${ctx.chat.id}\n${greeting}`, {
        reply_markup: this.mainKeyboard(),
      });
    });

    bot.command('help', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sendHelp(ctx);
    });

    bot.hears('📖 Help', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sendHelp(ctx);
    });

    bot.hears('📊 Status', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sendStatus(ctx);
    });

    bot.hears('🛑 Stop', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const ok = this.pipeline.requestStop();
      await ctx.reply(
        ok
          ? '🛑 Stop requested — pipeline will finish after the current step'
          : 'Pipeline is not running.',
      );
    });

    bot.hears('🚀 Run', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const target = this.activeTarget.get(ctx.chat.id);
      if (!target) return void (await ctx.reply('Set a target first: /target <path>'));
      if (this.pipeline.isRunning())
        return void (await ctx.reply('Pipeline is already running.'));
      const autoApprove = this.autoApprove.get(ctx.chat.id) ?? false;
      await ctx.reply(
        `🚀 Starting pipeline in ${target}${autoApprove ? ' (auto-merge on)' : ''}`,
      );
      void this.runPipelineForChat(ctx.api, ctx.chat.id, target, {
        autoApprove,
      });
    });

    bot.command('auto', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const arg = ctx.match?.trim().toLowerCase();
      if (arg === 'on' || arg === 'off') {
        const value = arg === 'on';
        this.autoApprove.set(ctx.chat.id, value);
        await this.chatSettings.patch(ctx.chat.id, { autoApprove: value });
        await ctx.reply(`auto-merge: ${arg}`);
        return;
      }
      const current = this.autoApprove.get(ctx.chat.id) ?? false;
      await ctx.reply(
        `auto-merge: ${current ? 'on' : 'off'}\nUsage: /auto on | off`,
      );
    });

    bot.command('new', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sessions.clear(ctx.chat.id);
      await ctx.reply('Session cleared.');
    });

    bot.command('target', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const input = ctx.match?.trim();
      if (!input) {
        const current = this.activeTarget.get(ctx.chat.id);
        return void (await ctx.reply(
          current
            ? `Target: ${current}`
            : 'Not set. /target owner/repo (clones into WORKSPACE_DIR) or /target /abs/path',
        ));
      }
      try {
        let resolved: string;
        let note: string;
        if (this.workspace.isRepoShorthand(input)) {
          const { path: p, cloned } = await this.workspace.ensureCloned(input);
          resolved = p;
          note = cloned ? ` (cloned into ${p})` : ` (${p})`;
        } else {
          resolved = this.workspace.resolveAbsolute(input);
          if (!fs.existsSync(resolved)) {
            fs.mkdirSync(resolved, { recursive: true });
            note = ' (created)';
          } else if (!fs.statSync(resolved).isDirectory()) {
            return void (await ctx.reply(
              `${resolved} exists but is not a directory`,
            ));
          } else {
            note = '';
          }
        }
        this.activeTarget.set(ctx.chat.id, resolved);
        await this.chatSettings.patch(ctx.chat.id, { target: resolved });
        const lines = [`Target: ${resolved}${note}`];
        if (!fs.existsSync(`${resolved}/.git`)) {
          lines.push(
            '⚠️ No .git — ask the agent in /groom to run `git init` and `gh repo create`, or do it manually.',
          );
        }
        await ctx.reply(lines.join('\n'));
      } catch (err) {
        await ctx.reply(
          `Could not set up target: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    bot.command('groom', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sessions.clear(ctx.chat.id);
      await ctx.reply(
        'Grooming mode. Describe the task — I will ask clarifying questions. When ready, say "save" and I will create GitHub Issues.',
      );
    });

    bot.command('status', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      await this.sendStatus(ctx);
    });

    bot.command('approve', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const ok = this.pipeline.provideApprove('approve');
      await ctx.reply(ok ? '✅ Approved' : 'No active approve-gate');
    });

    bot.command('stop', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const ok = this.pipeline.requestStop();
      await ctx.reply(
        ok
          ? '🛑 Stop requested — pipeline will finish after the current step'
          : 'Pipeline is not running.',
      );
    });

    bot.command(['force_stop', 'forcestop'], async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const ok = this.pipeline.forceStop();
      await ctx.reply(
        ok
          ? '🚨 FORCE STOP — aborting the current step now'
          : 'Pipeline is not running.',
      );
    });

    bot.command('reject', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const ok = this.pipeline.provideApprove('reject');
      await ctx.reply(ok ? '❌ Rejected' : 'No active approve-gate');
    });

    bot.command('review', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const target = this.activeTarget.get(ctx.chat.id);
      if (!target) return void (await ctx.reply('Set a target first: /target <path>'));
      const pr = Number(ctx.match?.trim());
      if (!Number.isInteger(pr) || pr <= 0)
        return void (await ctx.reply('/review <prNumber>'));
      await this.handleAdhocReview(ctx, target, pr);
    });

    bot.command('fix', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const target = this.activeTarget.get(ctx.chat.id);
      if (!target) return void (await ctx.reply('Set a target first: /target <path>'));
      const pr = Number(ctx.match?.trim());
      if (!Number.isInteger(pr) || pr <= 0)
        return void (await ctx.reply('/fix <prNumber>'));
      await this.handleAdhocFix(ctx, target, pr);
    });

    bot.command('merge', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const target = this.activeTarget.get(ctx.chat.id);
      if (!target) return void (await ctx.reply('Set a target first: /target <path>'));
      const pr = Number(ctx.match?.trim());
      if (!Number.isInteger(pr) || pr <= 0)
        return void (await ctx.reply('/merge <prNumber>'));
      try {
        await this.github.mergePr(target, pr);
        await ctx.reply(`🚀 merged PR #${pr}`);
      } catch (err) {
        await ctx.reply(
          `Merge error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    bot.command('run', async (ctx) => {
      if (!this.authorized(ctx.chat.id)) return;
      const target = this.activeTarget.get(ctx.chat.id);
      if (!target) return void (await ctx.reply('Set a target first: /target <path>'));
      if (this.pipeline.isRunning())
        return void (await ctx.reply('Pipeline is already running.'));

      const autoApprove = this.autoApprove.get(ctx.chat.id) ?? false;
      await ctx.reply(
        `🚀 Starting pipeline in ${target}${autoApprove ? ' (auto-merge on)' : ''}`,
      );
      void this.runPipelineForChat(ctx.api, ctx.chat.id, target, {
        autoApprove,
      });
    });

    bot.on('message:text', async (ctx) => {
      const chatId = ctx.chat.id;
      if (!this.authorized(chatId)) {
        this.logger.warn(
          `denied chat_id=${chatId} user=@${ctx.from?.username ?? '?'}`,
        );
        await ctx.reply(`Access denied. chat_id: ${chatId}`);
        return;
      }
      const prompt = ctx.message.text;
      if (prompt.startsWith('/')) return;
      await this.handleGroomingTurn(ctx, chatId, prompt);
    });
  }

  private async handleAdhocFix(ctx: Context, target: string, prNumber: number) {
    const chatId = ctx.chat!.id;
    const repoId = await this.github.repoIdentifier(target);
    const linked = await this.github.linkedIssueNumbers(target, prNumber);
    let resumeSid: string | undefined;
    let issueNum: number | undefined;
    for (const n of linked) {
      const sid = this.ticketSessions.get(this.github.ticketKey(repoId, n));
      if (sid) {
        resumeSid = sid;
        issueNum = n;
        break;
      }
    }
    const status = resumeSid
      ? `🔧 Fix PR #${prNumber} (resume dev session for issue #${issueNum})`
      : `🔧 Fix PR #${prNumber} (no resume — fresh session)`;
    const initial = await ctx.reply(status);
    const live = new LiveMessage(ctx.api, chatId, initial.message_id, this.logger);

    try {
      for await (const ev of this.agent.askStream({
        prompt: `Review comments have been left on your PR #${prNumber}. Read them (inline via "gh api repos/<owner>/<repo>/pulls/${prNumber}/comments" and general discussion via "gh pr view ${prNumber} --comments"), apply the fixes, and push to the same branch.`,
        cwd: target,
        systemPrompt: DEV_FIX_PROMPT,
        sessionId: resumeSid,
      })) {
        live.feed(ev);
        if (ev.kind === 'done' && ev.sessionId && issueNum) {
          await this.ticketSessions.set(
            this.github.ticketKey(repoId, issueNum),
            ev.sessionId,
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`adhoc-fix: ${msg}`);
      await ctx.reply(`Error: ${msg}`);
      return;
    }
    await live.finalize();
    await live.sendFullText();
  }

  private async handleAdhocReview(
    ctx: Context,
    target: string,
    prNumber: number,
  ) {
    const chatId = ctx.chat!.id;
    const initial = await ctx.reply(`⏳ Review PR #${prNumber}…`);
    const live = new LiveMessage(ctx.api, chatId, initial.message_id, this.logger);
    try {
      for await (const ev of this.agent.askStream({
        prompt: `Review PR #${prNumber} in the current repo. Read the diff via "gh pr diff ${prNumber}", and the PR body via "gh pr view ${prNumber}" if needed. At the end, submit a decision via "gh pr review ${prNumber} --approve" or "--request-changes" with concrete comments.`,
        cwd: target,
        systemPrompt: REVIEW_PROMPT,
      })) {
        live.feed(ev);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`adhoc-review: ${msg}`);
      await ctx.reply(`Error: ${msg}`);
      return;
    }
    await live.finalize();
    await live.sendFullText();
  }

  private async handleGroomingTurn(
    ctx: Context,
    chatId: number,
    prompt: string,
  ) {
    const sessionId = this.sessions.get(chatId);
    const target = this.activeTarget.get(chatId);
    this.logger.log(
      `[groom] ${chatId}${sessionId ? ` resume=${sessionId.slice(0, 8)}` : ' new'}: ${prompt.slice(0, 120)}`,
    );

    const initial = await ctx.reply('⏳ Thinking…');
    const live = new LiveMessage(ctx.api, chatId, initial.message_id, this.logger);

    try {
      for await (const ev of this.agent.askStream({
        prompt,
        sessionId,
        cwd: target,
        systemPrompt: GROOM_PROMPT,
      })) {
        live.feed(ev);
        if (ev.kind === 'start' || ev.kind === 'done') {
          const sid = ev.kind === 'start' ? ev.sessionId : ev.sessionId;
          if (sid) await this.sessions.set(chatId, sid);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`tg-error: ${msg}`);
      await ctx.reply(`Error: ${msg}`);
      return;
    }

    await live.finalize();
    await live.sendFullText();
  }

  private async runPipelineForChat(
    api: Api,
    chatId: number,
    target: string,
    options: { autoApprove?: boolean; initialState?: import('../agent/session-store.service.js').PipelineState } = {},
  ) {
    let live: LiveMessage | null = null;

    await this.chatSettings.patch(chatId, {
      target,
      autoApprove: options.autoApprove,
      pipelineActive: true,
    });

    const onStateChange = async (
      s: import('../agent/session-store.service.js').PipelineState | null,
    ) => {
      await this.chatSettings.patch(chatId, {
        pipelineState: s ?? undefined,
      });
    };

    const closeLive = async () => {
      if (live) {
        await live.finalize();
        await live.sendFullText();
        live = null;
      }
    };

    const say = (text: string) => api.sendMessage(chatId, text);

    try {
      for await (const ev of this.pipeline.run(target, {
        autoApprove: options.autoApprove,
        initialState: options.initialState,
        onStateChange,
      })) {
        if (ev.kind === 'pipeline_start') {
          await say(`📋 ${ev.totalIssues} ready issue(s) in the queue`);
        } else if (ev.kind === 'stage_start') {
          await closeLive();
          await say(`▶️ stage=${ev.stage} issue=#${ev.issue}: ${ev.title}`);
          const m = await api.sendMessage(chatId, '⏳ Starting…');
          live = new LiveMessage(api, chatId, m.message_id, this.logger);
        } else if (ev.kind === 'stage_progress' && live) {
          live.feed(ev.event);
        } else if (ev.kind === 'stage_done') {
          await closeLive();
          await say(`✅ stage=${ev.stage} issue=#${ev.issue}`);
        } else if (ev.kind === 'stage_failed') {
          await closeLive();
          await say(`❌ stage=${ev.stage} issue=#${ev.issue}\n${ev.reason}`);
        } else if (ev.kind === 'ci_status') {
          if (ev.allGreen) {
            await say(`🟢 CI green — PR #${ev.prNumber}`);
          } else {
            await say(
              `🔴 CI red — PR #${ev.prNumber}\nfailing: ${ev.failedNames.join(', ') || '(unknown)'}`,
            );
          }
        } else if (ev.kind === 'ci_waiting') {
          await say(
            `⏳ CI running — PR #${ev.prNumber} (${Math.round(ev.elapsedMs / 1000)}s)`,
          );
        } else if (ev.kind === 'review_decision') {
          const emoji =
            ev.decision === 'APPROVED'
              ? '✅'
              : ev.decision === 'CHANGES_REQUESTED'
                ? '🔁'
                : '❓';
          await say(
            `${emoji} review PR #${ev.prNumber}: ${ev.decision || '(no decision)'}`,
          );
        } else if (ev.kind === 'awaiting_approve') {
          await say(
            `⏸ PR #${ev.prNumber} (issue #${ev.issue}) — /approve to merge, /reject to reject`,
          );
        } else if (ev.kind === 'approved') {
          await say(`🚀 merged PR #${ev.prNumber} (issue #${ev.issue})`);
        } else if (ev.kind === 'rejected') {
          await say(`❌ rejected PR #${ev.prNumber} (issue #${ev.issue})`);
        } else if (ev.kind === 'polling') {
          await say(
            `💤 no ready issues, polling every ${ev.intervalMs / 1000}s. /stop to stop.`,
          );
        } else if (ev.kind === 'pipeline_done') {
          await say(`🏁 pipeline stopped`);
        }
      }
    } catch (err) {
      await closeLive();
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`pipeline: ${msg}`);
      await say(`Pipeline error: ${msg}`);
    } finally {
      await this.chatSettings.patch(chatId, { pipelineActive: false });
    }
  }
}
