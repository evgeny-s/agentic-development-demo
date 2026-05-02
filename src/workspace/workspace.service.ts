import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const REPO_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

function expandHome(p: string): string {
  if (p.startsWith('~/') || p === '~') return path.join(os.homedir(), p.slice(1));
  return p;
}

@Injectable()
export class WorkspaceService {
  private readonly logger = new Logger(WorkspaceService.name);

  rootDir(): string {
    return expandHome(process.env.WORKSPACE_DIR ?? '~/agentic-workspaces');
  }

  resolvePath(ownerRepo: string): string {
    return path.join(this.rootDir(), ownerRepo);
  }

  isRepoShorthand(input: string): boolean {
    return REPO_REGEX.test(input);
  }

  async ensureCloned(ownerRepo: string): Promise<{ path: string; cloned: boolean }> {
    const target = this.resolvePath(ownerRepo);
    if (fs.existsSync(target)) {
      if (!fs.statSync(target).isDirectory()) {
        throw new Error(`${target} exists but is not a directory`);
      }
      return { path: target, cloned: false };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const url = `git@github.com:${ownerRepo}.git`;
    this.logger.log(`cloning ${url} → ${target}`);
    await run('git', ['clone', url, target], { maxBuffer: 50 * 1024 * 1024 });
    return { path: target, cloned: true };
  }

  resolveAbsolute(input: string): string {
    const expanded = expandHome(input);
    return path.resolve(expanded);
  }
}
