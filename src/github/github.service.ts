import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const COMMON_GH_PATHS = [
  '/opt/homebrew/bin/gh',
  '/usr/local/bin/gh',
  '/home/linuxbrew/.linuxbrew/bin/gh',
  '/usr/bin/gh',
];

export type Issue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
};

export const PIPELINE_LABELS: Array<{ name: string; color: string; description: string }> = [
  { name: 'ready', color: '0e8a16', description: 'Ready for dev pickup' },
  { name: 'in-progress', color: 'fbca04', description: 'Agent is working on this' },
  { name: 'done', color: 'c0c0c0', description: 'Merged' },
  { name: 'rejected', color: 'b60205', description: 'Manually rejected' },
  { name: 'failed', color: '8b0000', description: 'Pipeline failure' },
];

@Injectable()
export class GithubService implements OnModuleInit {
  private readonly logger = new Logger(GithubService.name);
  private ghBin = 'gh';
  private repoIdCache = new Map<string, string>();

  async onModuleInit() {
    if (process.env.GH_BIN) {
      this.ghBin = process.env.GH_BIN;
    } else {
      for (const p of COMMON_GH_PATHS) {
        if (fs.existsSync(p)) {
          this.ghBin = p;
          break;
        }
      }
      if (this.ghBin === 'gh') {
        try {
          const { stdout } = await run('/bin/sh', ['-lc', 'command -v gh']);
          const resolved = stdout.trim();
          if (resolved) this.ghBin = resolved;
        } catch {
          /* ignore — leave as "gh", will throw on first call with clear error */
        }
      }
    }
    this.logger.log(`gh binary: ${this.ghBin}`);
  }

  private async gh(args: string[], cwd?: string): Promise<string> {
    if (cwd && !fs.existsSync(cwd)) {
      throw new Error(`target folder does not exist: ${cwd}`);
    }
    try {
      const { stdout } = await run(this.ghBin, args, {
        cwd,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') {
        if (!fs.existsSync(this.ghBin)) {
          throw new Error(
            `gh CLI not found (${this.ghBin}). Set GH_BIN in .env or install gh.`,
          );
        }
        throw new Error(
          `ENOENT while launching gh — most likely cwd "${cwd}" is not accessible`,
        );
      }
      throw err;
    }
  }

  async ensureLabels(repoCwd: string): Promise<void> {
    for (const { name, color, description } of PIPELINE_LABELS) {
      try {
        await this.gh(
          [
            'label',
            'create',
            name,
            '--color',
            color,
            '--description',
            description,
            '--force',
          ],
          repoCwd,
        );
      } catch (err) {
        this.logger.warn(
          `ensureLabel ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async repoIdentifier(repoCwd: string): Promise<string> {
    const cached = this.repoIdCache.get(repoCwd);
    if (cached) return cached;
    try {
      const raw = await this.gh(
        ['repo', 'view', '--json', 'nameWithOwner'],
        repoCwd,
      );
      const parsed = JSON.parse(raw) as { nameWithOwner?: string };
      const id = parsed.nameWithOwner ?? path.basename(repoCwd);
      this.repoIdCache.set(repoCwd, id);
      return id;
    } catch {
      const id = path.basename(repoCwd);
      this.repoIdCache.set(repoCwd, id);
      return id;
    }
  }

  ticketKey(repoId: string, issueNumber: number): string {
    return `${repoId}#${issueNumber}`;
  }

  async getIssue(repoCwd: string, issueNumber: number): Promise<Issue> {
    const raw = await this.gh(
      [
        'issue',
        'view',
        String(issueNumber),
        '--json',
        'number,title,body,labels,state',
      ],
      repoCwd,
    );
    const parsed = JSON.parse(raw) as {
      number: number;
      title: string;
      body: string;
      labels: { name: string }[];
      state: string;
    };
    return {
      number: parsed.number,
      title: parsed.title,
      body: parsed.body,
      labels: parsed.labels.map((l) => l.name),
      state: parsed.state.toLowerCase() as 'open' | 'closed',
    };
  }

  async listIssues(repoCwd: string, label?: string): Promise<Issue[]> {
    const args = [
      'issue',
      'list',
      '--json',
      'number,title,body,labels,state',
      '--limit',
      '100',
    ];
    if (label) args.push('--label', label);
    const raw = await this.gh(args, repoCwd);
    const arr = JSON.parse(raw) as Array<{
      number: number;
      title: string;
      body: string;
      labels: { name: string }[];
      state: string;
    }>;
    return arr.map((i) => ({
      number: i.number,
      title: i.title,
      body: i.body,
      labels: i.labels.map((l) => l.name),
      state: i.state.toLowerCase() as 'open' | 'closed',
    }));
  }

  async createIssue(
    repoCwd: string,
    title: string,
    body: string,
    labels: string[] = [],
  ): Promise<number> {
    const args = ['issue', 'create', '--title', title, '--body', body];
    for (const l of labels) args.push('--label', l);
    const out = await this.gh(args, repoCwd);
    const match = out.match(/\/issues\/(\d+)/);
    if (!match) throw new Error(`could not parse issue number from: ${out}`);
    return Number(match[1]);
  }

  async setLabels(
    repoCwd: string,
    issueNumber: number,
    add: string[] = [],
    remove: string[] = [],
  ): Promise<void> {
    const args = ['issue', 'edit', String(issueNumber)];
    for (const l of add) args.push('--add-label', l);
    for (const l of remove) args.push('--remove-label', l);
    if (add.length === 0 && remove.length === 0) return;
    await this.gh(args, repoCwd);
  }

  async linkedIssueNumbers(
    repoCwd: string,
    prNumber: number,
  ): Promise<number[]> {
    try {
      const raw = await this.gh(
        ['pr', 'view', String(prNumber), '--json', 'closingIssuesReferences'],
        repoCwd,
      );
      const parsed = JSON.parse(raw) as {
        closingIssuesReferences?: Array<{ number: number }>;
      };
      return parsed.closingIssuesReferences?.map((x) => x.number) ?? [];
    } catch (err) {
      this.logger.warn(
        `linkedIssueNumbers PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  async currentPrNumber(repoCwd: string): Promise<number> {
    const raw = await this.gh(['pr', 'view', '--json', 'number'], repoCwd);
    const parsed = JSON.parse(raw) as { number?: number };
    if (typeof parsed.number !== 'number')
      throw new Error('no PR linked to current branch');
    return parsed.number;
  }

  async viewPrDecision(repoCwd: string, prNumber: number): Promise<string> {
    const raw = await this.gh(
      ['pr', 'view', String(prNumber), '--json', 'reviewDecision'],
      repoCwd,
    );
    const parsed = JSON.parse(raw) as { reviewDecision?: string };
    return parsed.reviewDecision ?? '';
  }

  async safeSetLabels(
    repoCwd: string,
    issueNumber: number,
    add: string[] = [],
    remove: string[] = [],
  ): Promise<void> {
    try {
      await this.setLabels(repoCwd, issueNumber, add, remove);
    } catch (err) {
      this.logger.warn(
        `setLabels #${issueNumber} ${JSON.stringify({ add, remove })}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async viewPr(
    repoCwd: string,
    prNumber: number,
  ): Promise<{
    state: string;
    mergeable: string;
    reviews: Array<{ state: string }>;
    comments: Array<{ body: string }>;
  }> {
    const raw = await this.gh(
      [
        'pr',
        'view',
        String(prNumber),
        '--json',
        'state,mergeable,reviews,comments',
      ],
      repoCwd,
    );
    return JSON.parse(raw);
  }

  async checkStatusRollup(
    repoCwd: string,
    prNumber: number,
  ): Promise<{
    checks: Array<{
      name: string;
      status: 'ok' | 'failed' | 'pending';
      url?: string;
      summary?: string;
    }>;
    allGreen: boolean;
    pending: boolean;
  }> {
    const raw = await this.gh(
      ['pr', 'view', String(prNumber), '--json', 'statusCheckRollup'],
      repoCwd,
    );
    const parsed = JSON.parse(raw) as {
      statusCheckRollup?: Array<Record<string, unknown>>;
    };
    const checks = (parsed.statusCheckRollup ?? []).map((c) => {
      if (c.__typename === 'CheckRun') {
        const status = String(c.status ?? '');
        const conclusion = String(c.conclusion ?? '');
        let s: 'ok' | 'failed' | 'pending' = 'ok';
        if (['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING'].includes(status))
          s = 'pending';
        else if (
          [
            'FAILURE',
            'CANCELLED',
            'TIMED_OUT',
            'ACTION_REQUIRED',
            'STARTUP_FAILURE',
          ].includes(conclusion)
        )
          s = 'failed';
        return {
          name: String(c.name ?? 'check'),
          status: s,
          url: (c.detailsUrl as string | undefined) ?? undefined,
          summary: (c.summary as string | undefined)?.slice(0, 200),
        };
      }
      const state = String(c.state ?? '');
      let s: 'ok' | 'failed' | 'pending' = 'ok';
      if (state === 'PENDING' || state === 'EXPECTED') s = 'pending';
      else if (state === 'ERROR' || state === 'FAILURE') s = 'failed';
      return {
        name: String(c.context ?? 'status'),
        status: s,
        url: (c.targetUrl as string | undefined) ?? undefined,
        summary: (c.description as string | undefined)?.slice(0, 200),
      };
    });
    const pending = checks.some((c) => c.status === 'pending');
    const anyFailed = checks.some((c) => c.status === 'failed');
    return { checks, allGreen: !pending && !anyFailed, pending };
  }

  async formalReview(
    repoCwd: string,
    prNumber: number,
    state: 'approve' | 'request-changes' | 'comment',
    body: string,
    env?: Record<string, string | undefined>,
  ): Promise<boolean> {
    if (!fs.existsSync(repoCwd)) return false;
    const flag =
      state === 'approve'
        ? '--approve'
        : state === 'request-changes'
          ? '--request-changes'
          : '--comment';
    const args = [
      'pr',
      'review',
      String(prNumber),
      flag,
      '--body',
      body.slice(0, 4000) || `Automated ${state} review`,
    ];
    try {
      const mergedEnv = env
        ? ({ ...process.env, ...env } as NodeJS.ProcessEnv)
        : undefined;
      await run(this.ghBin, args, {
        cwd: repoCwd,
        maxBuffer: 10 * 1024 * 1024,
        env: mergedEnv,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('your own pull request')) {
        this.logger.warn(
          `formalReview PR #${prNumber}: same-user (no GH_TOKEN_REVIEW), skipped ${state}`,
        );
      } else {
        this.logger.warn(
          `formalReview PR #${prNumber} (${state}): ${msg.slice(0, 200)}`,
        );
      }
      return false;
    }
  }

  async closeIssue(repoCwd: string, issueNumber: number): Promise<void> {
    try {
      await this.gh(['issue', 'close', String(issueNumber)], repoCwd);
    } catch (err) {
      this.logger.warn(
        `closeIssue #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async mergePr(repoCwd: string, prNumber: number): Promise<void> {
    await this.gh(
      ['pr', 'merge', String(prNumber), '--squash', '--delete-branch'],
      repoCwd,
    );
  }

  async authStatus(): Promise<boolean> {
    try {
      await this.gh(['auth', 'status']);
      return true;
    } catch (err) {
      this.logger.warn(
        `gh auth not configured: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
}
