# CLAUDE.md — Project Envoy (email-driven AI agent platform)

## What this project is
A Carly-style assistant users talk to by email. Architecture, data model,
and milestones are defined in docs/SPEC.md — read it before any non-trivial
task. SPEC.md is the source of truth; do not invent requirements beyond it.

## Workflow rules
0. Current phase: M0 — a single-file proof-of-concept in src/agent.ts.
   No database, no email, no queue yet. Keep it minimal and readable.
1. Work on ONE milestone (SPEC.md §10) or one clearly-scoped task at a time.
2. Before large changes, write the plan to PLAN.md and pause for approval if
   anything deviates from SPEC.md.
3. After completing a milestone or significant task, append a PLAIN-ENGLISH
   summary to docs/PROGRESS.md (max 5 sentences: what was built, what works
   now, decisions made, what's next, blockers). No jargon — written for a
   non-programmer.
4. Run the relevant tests before declaring anything done. Fix failures before
   moving on; never stack work on broken code.
5. Commit after every working step with a descriptive message
   (`feat(api): ...`, `fix(worker): ...`). Never commit .env or secrets.
6. Ask before anything involving: payments, data deletion, sending real
   emails to third parties, or changing the database schema of a completed
   milestone.

## Tech stack (do not deviate without asking)
- TypeScript (Node 20+), pnpm workspaces + turbo monorepo (from M1 on)
- Fastify API, BullMQ worker, Next.js dashboard
- Drizzle ORM + PostgreSQL, Redis (BullMQ), Anthropic API, Composio, Resend
- Tests: Vitest. Lint: ESLint + strict TS. No `any` unless justified in a comment.
- Model: claude-sonnet-4-5 for the agent (NOT opus) to keep costs low.

## Repo layout (from M1 onward)
apps/api · apps/worker · apps/web · packages/db · packages/agent · packages/shared
New code goes in the package it belongs to; shared types live in packages/shared.
(During M0 there is just src/agent.ts and a package.json — no monorepo yet.)

## Git worktree / parallel-session rules (IMPORTANT, applies from M3+)
Multiple Claude Code instances may run in parallel, each in its own worktree.
- You are responsible ONLY for the branch/worktree you are running in.
  Never read from or write to sibling worktree directories.
- Stay in your lane: only modify the apps/packages your task requires. If your
  task needs changes in a package another stream likely owns (e.g.
  packages/shared types), make the minimal change and flag it prominently in
  PROGRESS.md and the commit message.
- NEVER hardcode infrastructure ports or connection strings. Always read
  DATABASE_URL and REDIS_URL from .env. Each worktree has its OWN .env with
  its own Postgres/Redis ports — do not assume 5432/6379.
- To start isolated infra for this worktree:
  `docker compose -p $(basename $PWD) up -d`
- Run database migrations only against this worktree's database.
- Do not run global/destructive commands: no `docker compose down -v` on
  shared resources, no `git worktree remove`, no force-push, no operations on
  branches other than the current one.
- Merging is the human's job. When your task is complete: commit, push the
  branch, write the PROGRESS.md summary, and stop. Do not merge into main.

## Environment & secrets
- All secrets via .env (gitignored). .env.example lists every required var.
  M0 needs only: ANTHROPIC_API_KEY.
  Later: COMPOSIO_API_KEY, RESEND_API_KEY, DATABASE_URL, REDIS_URL,
  DB_PORT, REDIS_PORT, APP_BASE_URL.
- In dev, NEVER send email to real third-party addresses. Use the owner's own
  test address or Resend test mode.

## Code conventions
- Zod schemas for all external inputs (webhooks, API bodies, env vars).
- Every agent-run step must be persisted to run_steps before proceeding (from M2).
- Webhook handlers: verify signature first, respond fast, do work in the queue.
- Keep functions small; colocate tests as *.test.ts next to the code.

## Definition of done (per task)
Code + tests passing + migration (if any) + PROGRESS.md entry + commit pushed.
