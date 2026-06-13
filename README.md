# Envoy

An email-driven AI agent platform — see [docs/SPEC.md](docs/SPEC.md) for the
full design and [docs/PROGRESS.md](docs/PROGRESS.md) for what's been built.

## Repo layout

```
apps/
  api/             Fastify server: inbound email webhook → enqueue BullMQ job
  worker/          BullMQ consumer: runs the agent loop, writes run_steps,
                   composes the threaded outbound reply (console.log for now)
packages/
  agent/           reusable Claude tool-use loop + system-prompt builder
                   + Composio Google Calendar tools (real) + mocks; CLI demo
  db/              Drizzle ORM schema, migrations, seed
  shared/          Zod schemas, threading/conversation helpers, queue contract
docker-compose.yml Postgres 16 + Redis 7 for local dev
```

## Quickstart (M3.5)

Prereqs: Node 20+, pnpm 9+, Docker.

```sh
# 1. Configure
cp .env.example .env
# Fill in:
# - ANTHROPIC_API_KEY            (used by the worker and the CLI)
# - COMPOSIO_API_KEY             (raw value, e.g. ak_xxxxx — no <> wrappers)
# - COMPOSIO_USER_ID             (entity/user ID of the connected Google account)
# - DEFAULT_TIMEZONE             (e.g. Europe/Berlin)
# - DB_PORT / REDIS_PORT         (per-worktree host ports; defaults 5432/6379)
# - DATABASE_URL / REDIS_URL     (must match the ports above)
# Set USE_MOCK_TOOLS=true to skip Composio and use the M0 fake tools offline.

# 2. Install + start Postgres and Redis
pnpm install
docker compose -p $(basename $PWD) up -d

# 3. Migrate + seed
pnpm db:migrate
pnpm db:seed

# 4. In two terminals
pnpm dev:api      # producer: validates + enqueues
pnpm dev:worker   # consumer: runs the agent loop
```

The API listens on `http://localhost:${API_PORT:-3000}`. The worker logs
"worker ready" on startup and prints step traces + the outbound email
block as each job completes.

### Try the webhook

POST a fake inbound email. The API resolves the recipient local-part to an
agent (`envoy` from the seed), stores the inbound message, creates a run
row with `status='queued'`, and enqueues a BullMQ job. The webhook returns
in tens of milliseconds. The worker picks up the job, runs the agent loop
against the configured tool provider (Composio Google Calendar by default;
the M0 mocks if `USE_MOCK_TOOLS=true`), persists each step into `runs` +
`run_steps`, and logs the composed outbound reply.

```sh
curl -X POST http://localhost:3000/webhooks/email \
  -H 'content-type: application/json' \
  -d '{
    "from": "owner@example.com",
    "to": "envoy@agents.localhost",
    "subject": "calendar",
    "bodyText": "What is on my calendar this Tuesday?",
    "messageId": "<msg-001@example.com>"
  }'
```

Response:

```json
{
  "threadId": "...",
  "inboundMessageId": "...",
  "runId": "...",
  "status": "queued"
}
```

The worker terminal shows step traces (each `tool_call` and `tool_result`
is persisted to `run_steps`) followed by the composed outbound email
block. The reply body is the model's answer — not the M1a echo.

### Try threading

Send a follow-up that references the first Message-ID — it should land on the
same thread:

```sh
curl -X POST http://localhost:3000/webhooks/email \
  -H 'content-type: application/json' \
  -d '{
    "from": "owner@example.com",
    "to": "envoy@agents.localhost",
    "subject": "Re: calendar",
    "bodyText": "Move the dentist appointment to next week.",
    "messageId": "<msg-002@example.com>",
    "inReplyTo": "<msg-001@example.com>"
  }'
```

The agent loads the last 20 messages from the thread, so the second turn
sees the prior exchange as conversation history.

Inspect rows directly:

```sh
docker compose -p $(basename $PWD) exec postgres \
  psql -U envoy -d envoy \
  -c "SELECT id, subject FROM threads;" \
  -c "SELECT direction, from_email, to_email, message_id FROM messages ORDER BY created_at;" \
  -c "SELECT id, status, trigger, input, length(output) FROM runs ORDER BY created_at DESC;" \
  -c "SELECT idx, type, tool_name FROM run_steps ORDER BY run_id, idx;"
```

## Gmail transport (M1b) — real email in and out via Composio

Free, no domain, no Resend. Composio polls a connected Gmail account
(~1 minute latency) and POSTs new messages to a webhook on our API;
the worker sends replies via `GMAIL_REPLY_TO_THREAD`.

The Gmail address is `envoy.assistant.demo@gmail.com`. The agent
slug Gmail-origin inbounds route to is `envoy` (configurable via
`ENVOY_AGENT_SLUG`). Outbound replies use Composio's
`GMAIL_REPLY_TO_THREAD` action — **this is transport, our code calls it
directly**; it is NOT in the agent's tool list.

### One-time manual setup

1. **Install cloudflared.** macOS: `brew install cloudflared`.
2. **Boot api + worker:** in two terminals run `pnpm dev:api` and
   `pnpm dev:worker`.
3. **Start the tunnel** in a third terminal:
   `cloudflared tunnel --url http://localhost:3000`. Cloudflared prints
   a public URL like `https://random-words-1234.trycloudflare.com`.
   Copy it.
4. **Open `https://platform.composio.dev`.**
5. **Find the Gmail trigger:** left sidebar → **Triggers** (or **Trigger
   Instances**) → filter by toolkit `Gmail` → find
   `GMAIL_NEW_GMAIL_MESSAGE` → **Create Instance** / **Add Trigger**.
6. **Pick the connected account** `envoy.assistant.demo@gmail.com`
   (auth config `ac_muIQNpZxYkOX`).
7. **Set the webhook destination URL** on the trigger instance to
   `<your-cloudflared-url>/webhooks/gmail`. Save.
8. **Copy the webhook signing secret** from the dashboard
   (**Settings → Webhooks** or the trigger instance page).
9. **Look up the Gmail toolkit version** under **Toolkits → Gmail →
   Version** (e.g. `20260601_00`). Composio v3 rejects `latest` at
   execute time.
10. **Edit `.env`** (already gitignored):
    ```dotenv
    COMPOSIO_WEBHOOK_SECRET=<paste-secret>
    ENVOY_GMAIL_ADDRESS=envoy.assistant.demo@gmail.com
    ENVOY_AGENT_SLUG=envoy
    REPLY_TO_ALLOWLIST=<your-personal-email>   # belt-and-braces in dev
    GMAIL_TOOLKIT_VERSION=<value-from-dashboard>
    ```
    Restart `pnpm dev:api` and `pnpm dev:worker`.

### Try it

From any email account, send a message to
`envoy.assistant.demo@gmail.com` with body "what's on my calendar this
week?". Expect a delay of up to a minute (Gmail polling), then a
threaded reply lands in your inbox.

### Troubleshooting

- **No webhook fired:** Composio dashboard → **Triggers → Trigger Logs**.
- **API logs say `401 invalid signature`:** the webhook secret in `.env`
  doesn't match the one in the dashboard — recopy.
- **API logs say `ignored: self-send`:** expected after each outbound;
  Gmail triggers fire on SENT mail too, the loop guard catches it.
- **Worker logs say `Toolkit version not specified`:** fill in
  `GMAIL_TOOLKIT_VERSION`.
- **Worker logs say `refused by REPLY_TO_ALLOWLIST`:** the recipient
  isn't on the dev allowlist. Add it to `.env`, or clear the variable
  to disable the check (not recommended while testing).

The existing `/webhooks/email` HTTP route AND `USE_MOCK_TOOLS=true`
remain fully functional; Gmail is an additional inbound/outbound
channel, not a replacement.

## Agent CLI

```sh
# Real Google Calendar (uses COMPOSIO_API_KEY + COMPOSIO_USER_ID)
pnpm agent "what's on my calendar this week?"
pnpm agent "Set up a coffee with josh@databricks.com next Tuesday afternoon"

# Offline / mock fallback
USE_MOCK_TOOLS=true pnpm agent "list my events"
```

The CLI uses the same `runAgentLoop` + `buildSystemPrompt` that the
webhook does — handy for testing prompt or tool changes without touching
Postgres. If Composio reports a missing/expired connection the CLI prints
a clear "reconnect Google Calendar" message and exits non-zero.

## Tests

```sh
pnpm test                            # all workspaces
pnpm --filter @envoy/api test        # just the API
```

## Worktree-safety note

Per [CLAUDE.md](CLAUDE.md), each worktree runs its own Postgres and Redis
on its own host ports via `DB_PORT` and `REDIS_PORT`. The docker-compose
file reads both from `.env`. Never hardcode 5432/6379 in code; everything
goes through `DATABASE_URL` and `REDIS_URL`.
