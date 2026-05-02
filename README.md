# Agentic Development Orchestrator

A long-running NestJS service that drives AI agents via the Claude Agent SDK
and automates the development cycle: **groom → dev → review → approve → merge**.

The interface is a Telegram bot. Execution is the Claude Code SDK on a local
machine (always-on Mac mini), authorized through an Anthropic Max subscription.

---

## Big picture

```
┌──────────────┐   Telegram   ┌────────────────────────────────────┐
│     User     │ ◀──────────▶ │  agentic-development (NestJS)      │
└──────────────┘              │                                    │
                              │   TelegramService  (grammy)        │
                              │   PipelineService                  │
                              │   AgentService   (Claude SDK)      │
                              │   GithubService  (gh CLI wrapper)  │
                              └────┬───────────────────┬───────────┘
                                   │                   │
                          Claude OAuth               gh CLI
                               ▼                       ▼
                      claude.ai subscription      GitHub repos
                      (tools: Bash/Read/Edit…)    (issues/PRs/labels)
```

Everything runs in one process. One pm2 app.

---

## Agent roles

| Role | When it runs | System prompt (short) | Session |
|------|--------------|-----------------------|---------|
| **groom** | During the `/groom` chat | Brainstorms tasks, then generates GitHub issues in "Description + Detailed plan" format with the `ready` label | Per-chat, persisted in `data/sessions.json` |
| **dev** | On every pipeline iteration | Picks an issue, creates a branch, implements it, writes tests, opens a PR with `Closes #N` | Per-ticket, persisted in `data/ticket-sessions.json` — so the agent can resume the same session on review fixes and remember the context |
| **review** | After dev pushes the branch | Fresh session (no history from dev), reads the diff, posts comments via `gh pr review` | Always fresh |

---

## Pipeline flow (variant A — serial)

1. The user runs `/run` (in the active target repo, with `ready`-labeled issues).
2. Orchestrator picks the first `ready` issue and switches it to `in-progress`.
3. **dev** implements → pushes → opens a PR. Its session id is stored.
4. **review** inspects the PR, leaves comments or approves.
5. If review requested changes — **dev** (resumed) fixes and pushes; review repeats. Max 1 cycle in MVP (2 in V1).
6. When review is clean → telegram message `PR #N ready — /approve or /reject`. **The pipeline blocks here.**
7. `/approve` → `gh pr merge --squash --delete-branch`, the issue is closed via `Closes #N`. Move on to the next `ready` issue.
8. `/reject` → `rejected` label, skip to the next.
9. When `ready` issues run out → `🏁 pipeline finished`.

**Source of truth** — GitHub Issues + PRs. Pipeline state can be reconstructed
from GH labels at any moment; we don't keep our own database.

---

## Local persistence (only what GitHub doesn't store)

- `data/sessions.json` — `chatId → Groomer sessionId`.
- `data/ticket-sessions.json` — `issueNumber → Dev sessionId`. Required so the
  `dev-fix` stage can resume the original developer session.

---

## Telegram commands (MVP)

| Command | What it does |
|---------|--------------|
| `/start` | Onboarding + show `chat_id` |
| `/target <absolute_path>` | Pick the target repo for this chat |
| `/target` | Show current target |
| `/groom` | Grooming mode: subsequent text messages go to the Groomer agent. When done, say "save" — it will write tickets through `gh` |
| `/new` | Reset grooming session |
| `/run` | Run the pipeline over all `ready` issues in the target |
| `/approve`, `/reject` | Reply to the approve gate |
| `/status` | Pipeline state, target, grooming session |

A plain text message outside any command → goes to the Groomer with live
streaming of `tool_use`/`tool_result` into a single "live" message, plus the
final answer as a separate message.

---

## Setup

### 1. System dependencies

- Node >= 22
- `claude` CLI signed in: `npx @anthropic-ai/claude-code auth login` (subscription)
- `gh` CLI signed in: `gh auth login`

### 2. Config

```bash
cp .env.example .env
# edit TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_IDS
```

### 3. Build and run

```bash
npm install
npm run build
npm start                             # foreground for dev
# or
npx pm2 start ecosystem.config.cjs    # daemon
npx pm2 save                          # + pm2 startup for autostart
```

### 4. Verify

```bash
npx pm2 logs agentic-development
```
In Telegram: `/start` → it replies with your `chat_id`.

---

## Security

With `permissionMode: bypassPermissions` the agent has **shell access under
the launching user's identity**.

Current protection:
1. `TELEGRAM_ALLOWED_CHAT_IDS` — the only real barrier.
2. `TELEGRAM_BOT_TOKEN` kept secret.
3. HTTP port bound to `127.0.0.1` — not reachable from outside.

**If you move to a VPS:** non-root user, `.env chmod 600`, `ufw deny` on the
port, Fail2ban, non-standard SSH. Alternative — Docker with only the working
folder mounted.

---

## What is NOT done in MVP (roadmap)

- Full Pipeline stages implementation (currently `pipeline.service.ts` is a
  skeleton with a dev stage, no PR number extraction, no review/merge).
- Auto-merge with timeout.
- Inline buttons `[Approve][Reject]`.
- QA stage with Playwright.
- 2 review cycles (currently 1).
- HTTP API for external triggers.
- Multiple target repos in parallel.
- Tailscale integration.

---

## History

The prototype lived in the neighboring `agent-sdk/` folder — that's where we
worked out the SDK, OAuth, Telegram streaming, and sessionId persistence. Here
it has been rewritten properly as a NestJS orchestrator with full pipeline
logic.
