import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AgentService } from '../agent/agent.service.js';

const runCmd = promisify(execFile);
import {
  type PipelineState,
  TicketSessionStore,
} from '../agent/session-store.service.js';
import { GithubService, type Issue } from '../github/github.service.js';
import { DEV_FIX_PROMPT, DEV_PROMPT, REVIEW_PROMPT } from './prompts.js';
import type { StreamEvent } from '../shared/types.js';

export type PipelineEvent =
  | { kind: 'pipeline_start'; totalIssues: number; resumed?: boolean }
  | { kind: 'stage_start'; stage: string; issue: number; title: string }
  | { kind: 'stage_progress'; stage: string; issue: number; event: StreamEvent }
  | { kind: 'stage_done'; stage: string; issue: number; summary: string }
  | { kind: 'stage_failed'; stage: string; issue: number; reason: string }
  | {
      kind: 'review_decision';
      issue: number;
      prNumber: number;
      decision: string;
    }
  | {
      kind: 'ci_status';
      issue: number;
      prNumber: number;
      allGreen: boolean;
      pending: boolean;
      failedNames: string[];
    }
  | { kind: 'ci_waiting'; issue: number; prNumber: number; elapsedMs: number }
  | { kind: 'awaiting_approve'; issue: number; prNumber: number }
  | { kind: 'approved'; issue: number; prNumber: number }
  | { kind: 'rejected'; issue: number; prNumber: number }
  | { kind: 'polling'; intervalMs: number }
  | { kind: 'pipeline_done' };

export type ApproveDecision = 'approve' | 'reject';

export type PipelineContext = {
  autoApprove?: boolean;
  initialState?: PipelineState;
  onStateChange?: (state: PipelineState | null) => Promise<void> | void;
};

const POLL_INTERVAL_MS = 60_000;
const POLL_STEP_MS = 2_000;
const MAX_FIX_ATTEMPTS = 1;
const MAX_CI_FIX_ATTEMPTS = 1;
const CI_WAIT_MAX_MS = 10 * 60_000;
const CI_POLL_INTERVAL_MS = 15_000;

type StageResult = { failed: boolean; sessionId?: string; text: string };

@Injectable()
export class PipelineService {
  private readonly logger = new Logger(PipelineService.name);
  private running = false;
  private stopRequested = false;
  private forceStopRequested = false;
  private currentAbort: AbortController | null = null;
  private pendingApprove: ((decision: ApproveDecision) => void) | null = null;

  constructor(
    private readonly agent: AgentService,
    private readonly ticketSessions: TicketSessionStore,
    private readonly github: GithubService,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  provideApprove(decision: ApproveDecision): boolean {
    if (!this.pendingApprove) return false;
    this.pendingApprove(decision);
    this.pendingApprove = null;
    return true;
  }

  requestStop(): boolean {
    if (!this.running) return false;
    this.stopRequested = true;
    if (this.pendingApprove) {
      this.pendingApprove('reject');
      this.pendingApprove = null;
    }
    return true;
  }

  forceStop(): boolean {
    if (!this.running) return false;
    this.stopRequested = true;
    this.forceStopRequested = true;
    if (this.currentAbort) {
      this.currentAbort.abort();
      this.currentAbort = null;
    }
    if (this.pendingApprove) {
      this.pendingApprove('reject');
      this.pendingApprove = null;
    }
    return true;
  }

  private waitForApprove(): Promise<ApproveDecision> {
    return new Promise((resolve) => {
      this.pendingApprove = resolve;
    });
  }

  async *run(
    repoCwd: string,
    ctx: PipelineContext = {},
  ): AsyncGenerator<PipelineEvent> {
    if (this.running) throw new Error('pipeline already running');
    this.running = true;
    this.stopRequested = false;
    this.forceStopRequested = false;
    try {
      await this.github.ensureLabels(repoCwd);
      let resumeState = ctx.initialState;

      while (!this.stopRequested) {
        let issuesToProcess: Issue[];
        if (resumeState) {
          try {
            const issue = await this.github.getIssue(
              repoCwd,
              resumeState.issueNumber,
            );
            issuesToProcess = [issue];
            this.logger.log(
              `resuming issue #${resumeState.issueNumber} at stage=${resumeState.stage}`,
            );
            yield { kind: 'pipeline_start', totalIssues: 1, resumed: true };
          } catch (err) {
            this.logger.warn(
              `resume issue fetch failed: ${err instanceof Error ? err.message : String(err)} — dropping state`,
            );
            await ctx.onStateChange?.(null);
            resumeState = undefined;
            continue;
          }
        } else {
          issuesToProcess = (
            await this.github.listIssues(repoCwd, 'ready')
          ).reverse();
          if (issuesToProcess.length === 0) {
            yield { kind: 'polling', intervalMs: POLL_INTERVAL_MS };
            for (
              let waited = 0;
              waited < POLL_INTERVAL_MS && !this.stopRequested;
              waited += POLL_STEP_MS
            ) {
              await new Promise((r) => setTimeout(r, POLL_STEP_MS));
            }
            continue;
          }
          yield {
            kind: 'pipeline_start',
            totalIssues: issuesToProcess.length,
          };
        }

        for (const issue of issuesToProcess) {
          if (this.stopRequested) break;
          const entryState = resumeState;
          resumeState = undefined;
          try {
            yield* this.processIssue(repoCwd, issue, ctx, entryState);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.error(`issue=#${issue.number} unhandled: ${msg}`);
            yield {
              kind: 'stage_failed',
              stage: 'pipeline',
              issue: issue.number,
              reason: msg,
            };
            await this.github.safeSetLabels(
              repoCwd,
              issue.number,
              ['failed'],
              ['in-progress', 'ready'],
            );
            await ctx.onStateChange?.(null);
          }
        }
      }

      yield { kind: 'pipeline_done' };
    } finally {
      this.running = false;
      this.stopRequested = false;
      this.forceStopRequested = false;
      this.currentAbort = null;
      this.pendingApprove = null;
    }
  }

  private async *processIssue(
    repoCwd: string,
    issue: Issue,
    ctx: PipelineContext,
    initialState?: PipelineState,
  ): AsyncGenerator<PipelineEvent> {
    const repoId = await this.github.repoIdentifier(repoCwd);
    const ticketKey = this.github.ticketKey(repoId, issue.number);

    let state: PipelineState = initialState ?? {
      issueNumber: issue.number,
      stage: 'dev',
      fixAttempts: 0,
    };

    const persist = async (s: PipelineState) => {
      state = s;
      await ctx.onStateChange?.(s);
    };
    const clear = () => ctx.onStateChange?.(null);

    await persist(state);

    // ── stage: dev ──────────────────────────────────────────
    if (state.stage === 'dev') {
      await this.github.safeSetLabels(
        repoCwd,
        issue.number,
        ['in-progress'],
        ['ready'],
      );

      const devResult = yield* this.runStage(
        'dev',
        issue,
        repoCwd,
        DEV_PROMPT,
        `Issue #${issue.number}: ${issue.title}\n\n${issue.body}`,
      );
      if (devResult.failed) {
        await this.github.safeSetLabels(
          repoCwd,
          issue.number,
          ['failed'],
          ['in-progress'],
        );
        await clear();
        return;
      }
      if (devResult.sessionId) {
        await this.ticketSessions.set(ticketKey, devResult.sessionId);
      }

      let prNumber: number;
      try {
        prNumber = await this.github.currentPrNumber(repoCwd);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const branch = await this.currentBranch(repoCwd).catch(() => '?');
        const diag =
          branch === 'main' || branch === 'master'
            ? `Dev stayed on ${branch} — most likely committed directly and never created a feat branch/PR. Check "git log ${branch}" in the target folder.`
            : `Dev is on branch "${branch}" but no PR was found — push might have failed or gh pr create did.`;
        yield {
          kind: 'stage_failed',
          stage: 'dev',
          issue: issue.number,
          reason: `no PR found after dev. ${diag} (${msg})`,
        };
        await this.github.safeSetLabels(
          repoCwd,
          issue.number,
          ['failed'],
          ['in-progress'],
        );
        await clear();
        return;
      }
      this.logger.log(`issue=#${issue.number} → PR #${prNumber}`);
      await persist({ ...state, stage: 'review', prNumber });
    }

    // ── stage: review ───────────────────────────────────────
    if (state.stage === 'review') {
      const reviewResult = yield* this.runStage(
        'review',
        issue,
        repoCwd,
        REVIEW_PROMPT,
        `Review PR #${state.prNumber}. Issue #${issue.number}: ${issue.title}\n\n${issue.body}`,
      );
      if (reviewResult.failed) {
        await clear();
        return;
      }
      const decision =
        this.parseDecision(reviewResult.text) ||
        (await this.safeReviewDecision(repoCwd, state.prNumber!));
      await this.postFormalReview(repoCwd, state.prNumber!, decision, reviewResult.text);
      yield {
        kind: 'review_decision',
        issue: issue.number,
        prNumber: state.prNumber!,
        decision,
      };

      if (
        decision === 'CHANGES_REQUESTED' &&
        (state.fixAttempts ?? 0) < MAX_FIX_ATTEMPTS
      ) {
        await persist({ ...state, stage: 'fix', lastDecision: decision });
      } else {
        await persist({
          ...state,
          stage: 'ci-check',
          lastDecision: decision,
        });
      }
    }

    // ── stage: fix ──────────────────────────────────────────
    if (state.stage === 'fix') {
      const devSid = this.ticketSessions.get(ticketKey);
      if (devSid) {
        const fixResult = yield* this.runStage(
          'dev-fix',
          issue,
          repoCwd,
          DEV_FIX_PROMPT,
          `PR #${state.prNumber} has review comments. Read "gh pr view ${state.prNumber} --comments" + inline ones via gh api, apply the fixes, push.`,
          devSid,
        );
        if (fixResult.failed) {
          await clear();
          return;
        }
        await persist({
          ...state,
          stage: 're-review',
          fixAttempts: (state.fixAttempts ?? 0) + 1,
        });
      } else {
        this.logger.warn(
          `no dev session for issue #${issue.number} — skipping fix loop`,
        );
        await persist({ ...state, stage: 'awaiting_approve' });
      }
    }

    // ── stage: re-review ────────────────────────────────────
    if (state.stage === 're-review') {
      const reviewResult = yield* this.runStage(
        'review',
        issue,
        repoCwd,
        REVIEW_PROMPT,
        `Re-review PR #${state.prNumber} after fixes for the previous comments.`,
      );
      if (reviewResult.failed) {
        await clear();
        return;
      }
      const decision =
        this.parseDecision(reviewResult.text) ||
        (await this.safeReviewDecision(repoCwd, state.prNumber!));
      await this.postFormalReview(
        repoCwd,
        state.prNumber!,
        decision,
        reviewResult.text,
      );
      yield {
        kind: 'review_decision',
        issue: issue.number,
        prNumber: state.prNumber!,
        decision,
      };
      await persist({
        ...state,
        stage: 'ci-check',
        lastDecision: decision,
      });
    }

    // ── stage: ci-check ─────────────────────────────────────
    if (state.stage === 'ci-check') {
      yield {
        kind: 'stage_start',
        stage: 'ci-check',
        issue: issue.number,
        title: issue.title,
      };
      const result = yield* this.waitForChecks(repoCwd, state.prNumber!, issue.number);
      yield {
        kind: 'ci_status',
        issue: issue.number,
        prNumber: state.prNumber!,
        allGreen: result.allGreen,
        pending: result.pending,
        failedNames: result.checks.filter((c) => c.status === 'failed').map((c) => c.name),
      };
      yield {
        kind: 'stage_done',
        stage: 'ci-check',
        issue: issue.number,
        summary: result.allGreen
          ? 'all checks green'
          : `red: ${result.checks.filter((c) => c.status === 'failed').map((c) => c.name).join(', ')}`,
      };

      if (result.allGreen) {
        await persist({ ...state, stage: 'awaiting_approve' });
      } else if ((state.ciFixAttempts ?? 0) < MAX_CI_FIX_ATTEMPTS) {
        await persist({ ...state, stage: 'ci-fix' });
      } else {
        yield {
          kind: 'stage_failed',
          stage: 'ci-check',
          issue: issue.number,
          reason: `CI still red after ${MAX_CI_FIX_ATTEMPTS} fix attempt(s). Manual action needed.`,
        };
        await persist({ ...state, stage: 'awaiting_approve' });
      }
    }

    // ── stage: ci-fix ───────────────────────────────────────
    if (state.stage === 'ci-fix') {
      const devSid = this.ticketSessions.get(ticketKey);
      if (!devSid) {
        this.logger.warn(
          `no dev session for issue #${issue.number} — skipping ci-fix`,
        );
        await persist({ ...state, stage: 'awaiting_approve' });
      } else {
        const snapshot = await this.github
          .checkStatusRollup(repoCwd, state.prNumber!)
          .catch(() => null);
        const failList =
          snapshot?.checks
            .filter((c) => c.status === 'failed')
            .map((c) => `- ${c.name}${c.summary ? `: ${c.summary}` : ''}${c.url ? ` (${c.url})` : ''}`)
            .join('\n') ?? '(checks not fetched)';

        const fixResult = yield* this.runStage(
          'ci-fix',
          issue,
          repoCwd,
          DEV_FIX_PROMPT,
          `CI on PR #${state.prNumber} is red. Failing checks:\n${failList}\n\nInspect the logs via "gh pr checks ${state.prNumber}" and "gh run view <run-id> --log-failed" (run id from the check URL), fix the root cause, push to the same branch.`,
          devSid,
        );
        if (fixResult.failed) {
          await clear();
          return;
        }
        await persist({
          ...state,
          stage: 'ci-check',
          ciFixAttempts: (state.ciFixAttempts ?? 0) + 1,
        });
      }
    }

    // ── stage: awaiting_approve (merge gate) ────────────────
    if (state.stage === 'awaiting_approve') {
      const finalCheck = await this.github
        .checkStatusRollup(repoCwd, state.prNumber!)
        .catch(() => null);
      const ciGreen = finalCheck?.allGreen ?? true;
      const canAutoMerge =
        ctx.autoApprove && state.lastDecision === 'APPROVED' && ciGreen;
      let userDecision: ApproveDecision;
      if (canAutoMerge) {
        userDecision = 'approve';
      } else {
        yield {
          kind: 'awaiting_approve',
          issue: issue.number,
          prNumber: state.prNumber!,
        };
        userDecision = await this.waitForApprove();
      }

      if (userDecision === 'approve') {
        try {
          await this.github.mergePr(repoCwd, state.prNumber!);
          await this.github.closeIssue(repoCwd, issue.number);
          await this.github.safeSetLabels(
            repoCwd,
            issue.number,
            ['done'],
            ['in-progress'],
          );
          yield {
            kind: 'approved',
            issue: issue.number,
            prNumber: state.prNumber!,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          yield {
            kind: 'stage_failed',
            stage: 'merge',
            issue: issue.number,
            reason: msg,
          };
        }
      } else {
        await this.github.safeSetLabels(
          repoCwd,
          issue.number,
          ['rejected'],
          ['in-progress'],
        );
        yield {
          kind: 'rejected',
          issue: issue.number,
          prNumber: state.prNumber!,
        };
      }
    }

    await clear();
  }

  private async *runStage(
    stage: string,
    issue: Issue,
    cwd: string,
    systemPrompt: string,
    prompt: string,
    resumeSession?: string,
  ): AsyncGenerator<PipelineEvent, StageResult> {
    const role: 'dev' | 'review' = stage === 'review' ? 'review' : 'dev';
    const env = this.envForRole(role);
    this.logger.log(
      `stage=${stage} issue=#${issue.number}${resumeSession ? ` (resume ${resumeSession.slice(0, 8)})` : ''}${env ? ` [${role}-identity]` : ''}`,
    );
    yield { kind: 'stage_start', stage, issue: issue.number, title: issue.title };

    let collected = '';
    let sid: string | undefined;
    let failed = false;

    const abort = new AbortController();
    this.currentAbort = abort;

    try {
      for await (const ev of this.agent.askStream({
        prompt,
        cwd,
        systemPrompt,
        sessionId: resumeSession,
        env,
        abortController: abort,
      })) {
        yield { kind: 'stage_progress', stage, issue: issue.number, event: ev };
        if (ev.kind === 'text') {
          collected += ev.text;
        } else if (ev.kind === 'done') {
          sid = ev.sessionId;
          collected = ev.text || collected;
        } else if (ev.kind === 'error') {
          failed = true;
          yield {
            kind: 'stage_failed',
            stage,
            issue: issue.number,
            reason: ev.message,
          };
        }
      }
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`stage=${stage} issue=#${issue.number} threw: ${msg}`);
      yield {
        kind: 'stage_failed',
        stage,
        issue: issue.number,
        reason: this.forceStopRequested
          ? `force-stopped: ${msg}`
          : msg,
      };
    } finally {
      if (this.currentAbort === abort) this.currentAbort = null;
    }

    if (!failed) {
      yield {
        kind: 'stage_done',
        stage,
        issue: issue.number,
        summary: collected.slice(0, 500),
      };
    }

    return { failed, sessionId: sid, text: collected };
  }

  private envForRole(
    role: 'dev' | 'review',
  ): Record<string, string | undefined> | undefined {
    const env: Record<string, string | undefined> = {};
    const tokenVar = role === 'dev' ? 'GH_TOKEN_DEV' : 'GH_TOKEN_REVIEW';
    const nameVar = role === 'dev' ? 'GH_USER_DEV_NAME' : 'GH_USER_REVIEW_NAME';
    const emailVar =
      role === 'dev' ? 'GH_USER_DEV_EMAIL' : 'GH_USER_REVIEW_EMAIL';

    const token = process.env[tokenVar];
    if (token) {
      env.GH_TOKEN = token;
      env.GITHUB_TOKEN = token;
    }
    const name = process.env[nameVar];
    if (name) {
      env.GIT_AUTHOR_NAME = name;
      env.GIT_COMMITTER_NAME = name;
    }
    const email = process.env[emailVar];
    if (email) {
      env.GIT_AUTHOR_EMAIL = email;
      env.GIT_COMMITTER_EMAIL = email;
    }
    return Object.keys(env).length > 0 ? env : undefined;
  }

  private async *waitForChecks(
    repoCwd: string,
    prNumber: number,
    issueNumber: number,
  ): AsyncGenerator<
    PipelineEvent,
    Awaited<ReturnType<GithubService['checkStatusRollup']>>
  > {
    const started = Date.now();
    let last: Awaited<ReturnType<GithubService['checkStatusRollup']>> | null =
      null;
    while (Date.now() - started < CI_WAIT_MAX_MS) {
      if (this.stopRequested) break;
      try {
        last = await this.github.checkStatusRollup(repoCwd, prNumber);
      } catch (err) {
        this.logger.warn(
          `checkStatusRollup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { checks: [], allGreen: true, pending: false };
      }
      if (!last.pending) return last;
      yield {
        kind: 'ci_waiting',
        issue: issueNumber,
        prNumber,
        elapsedMs: Date.now() - started,
      };
      for (
        let waited = 0;
        waited < CI_POLL_INTERVAL_MS && !this.stopRequested;
        waited += POLL_STEP_MS
      ) {
        await new Promise((r) => setTimeout(r, POLL_STEP_MS));
      }
    }
    return last ?? { checks: [], allGreen: true, pending: false };
  }

  private async currentBranch(cwd: string): Promise<string> {
    const { stdout } = await runCmd(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd },
    );
    return stdout.trim();
  }

  private async postFormalReview(
    repoCwd: string,
    prNumber: number,
    decision: string,
    reviewText: string,
  ): Promise<void> {
    const state =
      decision === 'APPROVED'
        ? 'approve'
        : decision === 'CHANGES_REQUESTED'
          ? 'request-changes'
          : null;
    if (!state) return;
    const body = reviewText
      .replace(/<<<DECISION:[^>]+>>>/g, '')
      .trim()
      .slice(0, 1000);
    await this.github.formalReview(
      repoCwd,
      prNumber,
      state,
      body,
      this.envForRole('review'),
    );
  }

  private parseDecision(text: string): string {
    if (text.includes('<<<DECISION:APPROVED>>>')) return 'APPROVED';
    if (text.includes('<<<DECISION:CHANGES_REQUESTED>>>'))
      return 'CHANGES_REQUESTED';
    return '';
  }

  private async safeReviewDecision(
    repoCwd: string,
    prNumber: number,
  ): Promise<string> {
    try {
      return await this.github.viewPrDecision(repoCwd, prNumber);
    } catch (err) {
      this.logger.warn(
        `viewPrDecision PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return '';
    }
  }
}
