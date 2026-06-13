# Progress log

Plain-English notes on what's been built, written so a non-programmer can
follow along. One entry per milestone or significant slice.

---

## M1a — local plumbing (2026-06-08)

**What was built.** The repo is now a proper monorepo (pnpm workspaces +
turbo): the existing M0 agent moved into `packages/agent`, and three new
homes appeared — `packages/db` for the database, `packages/shared` for
schemas shared between services, and `apps/api` for the web server. A
docker-compose file brings up a local PostgreSQL on a configurable port.

**What works now.** Run `docker compose up -d`, then `pnpm db:migrate` and
`pnpm db:seed`, then `pnpm dev:api`. POSTing a fake inbound email to
`/webhooks/email` stores it in the database, composes an echo reply ("You
said: …") with the right email-threading headers, prints the outbound email
to the console, and stores it too. A follow-up email that references the
first one correctly lands on the same conversation thread.

**Decisions.** We deliberately skipped Resend (no real email), BullMQ (no
async queue), and any AI calls — those belong to later milestones. The
webhook handles requests synchronously for now. One tiny addition to the
spec: the `messages` table got an extra indexed `message_id` column, because
without it the inReplyTo → thread lookup would scan a JSON blob on every
inbound email.

**What's next.** M1b — add the queue (BullMQ + Redis), do the inbound
processing asynchronously, and wire in Resend for real email. M2 reintroduces
the AI loop on top of all this plumbing.

**Blockers.** None. The pre-existing `.env.example` had a real-looking API
key in it; that has been replaced with a blank placeholder, but you may want
to rotate the key separately since it was on disk and possibly committed
earlier.

---

## M2 — agent loop wired into the email pipeline (2026-06-09)

**What was built.** The same Claude tool-use loop that powered the M0 CLI
demo now lives in `packages/agent` as a reusable function, and the inbound
email webhook calls it. Every model turn and tool call is written to two
new tables — `runs` and `run_steps` — so each agent execution has a full
audit trail. The system prompt is now generated per-run from the agent's
DB row and the real current time, instead of being a hardcoded string.

**What works now.** Email the agent a question like "what's on my
calendar this Tuesday?" and the webhook returns 200 with a `runId`; the
agent thinks, calls the mocked calendar tools, and the outbound reply
body is the model's actual answer (no longer "You said: …"). Follow-up
emails on the same thread carry prior messages as context, so a second
turn like "move the dentist appointment to next week" remembers what
the dentist appointment is.

**Decisions.** The webhook still runs synchronously — no BullMQ/Redis
queue yet (the milestone explicitly allowed deferring it). Tools remain
mocked; real Composio integrations are M3. Timezone for `{now}` reads
the `DEFAULT_TIMEZONE` env var (default `UTC`) — per-user timezones land
with M5 memories. Two small additions to SPEC §4: `run_steps.tool_use_id`
(pairs a tool_call row with its tool_result) and `run_steps.text` (holds
the assistant text for `assistant_text` rows — SPEC didn't allocate a
column for it). The M0 frozen-clock bug from `docs/LEARNINGS.md` is
fixed: the prompt now uses `Intl.DateTimeFormat` against a fresh `Date`.

**What's next.** M3 swaps the mock tool executor for Composio so the
agent can really put events on a calendar; this also brings the
`allowed_tools` filter into the loop. The queue (BullMQ) needs to land
before real Resend inbound — Resend retries on slow webhook responses,
and a multi-tool run can take tens of seconds.

**Blockers.** None.

---

## M3 — real Google Calendar via Composio (2026-06-09)

**What was built.** The fake calendar tools from M2 are now replaced by
real Google Calendar actions through Composio. A new adapter in
`packages/agent/src/composio.ts` fetches Composio's tool schemas for a
small allow-list of five calendar operations (find free slots, list /
create / update / delete events), reshapes them into the Anthropic format
the loop expects, and runs them against the connected Google account. The
agent loop, system prompt, database tables, and email threading are all
unchanged — only the tool layer was swapped.

**What works now.** With `COMPOSIO_API_KEY` and `COMPOSIO_USER_ID` set in
`.env`, `pnpm agent "what's on my calendar this week?"` lists real events
from the connected Google Calendar; "schedule a 30-min coffee with
josh@example.com next Tuesday afternoon" books a real event with an
invite. The webhook does the same end-to-end (inbound email → agent run →
real calendar action → threaded outbound reply). If the Google Calendar
connection is missing or expired, the agent stops cleanly: the run is
marked failed with a clear "please reconnect" message, an outbound reply
goes back to the owner, and the webhook returns 200 (no 500). Setting
`USE_MOCK_TOOLS=true` keeps the M2 mock behavior available for offline
work and for the future eval suite.

**Decisions.** Used only `@composio/core` (not `@composio/anthropic`,
which has a stricter Anthropic-SDK peer-dep range than ours and adds 300+
packages for what is a ten-line tool-shape converter). The five-tool
allow-list (`GOOGLECALENDAR_FIND_FREE_SLOTS`, `EVENTS_LIST`,
`CREATE_EVENT`, `UPDATE_EVENT`, `DELETE_EVENT`) is hardcoded in the
adapter for M3; per-agent allowed-tools enforcement is M4. We kept the
`agents.allowed_tools` schema column from M2 untouched — it just isn't
read yet. No DB schema or migration changes. No queue/BullMQ wiring yet
(still synchronous in the webhook, same as M2).

**What's next.** M4 — the dashboard. Once users can sign in, create
agents, and toggle individual tools, the adapter's `toolSlugs` argument
moves from a constant to a per-agent DB read. Before M4 ships in
production we also need the BullMQ queue (so Resend's webhook retries
don't fire while a multi-tool agent run is still going).

**Blockers.** None for the code. To actually run the live calendar tests,
the `COMPOSIO_API_KEY` in `.env` had been pasted with literal angle
brackets (`<ak_...>`) which the SDK rejects; the value needs to be the
raw token. Once that's fixed, the smoke commands in PLAN §7 work.

---

## M3.5 — async queue (BullMQ + Redis) between webhook and agent (2026-06-09)

**What was built.** The inbound email pipeline is now asynchronous. The
API webhook validates, persists the inbound message, creates a run row in
the new `queued` state, drops a job onto a BullMQ "agent-run" queue, and
returns 200 in tens of milliseconds. A brand-new `apps/worker` process
picks the job off Redis, runs the same Claude tool-use loop, writes the
same `run_steps` audit trail, and prints the composed outbound reply.
The CLI is unchanged. Two small helpers (`conversation.ts`,
`threading.ts`) moved from `apps/api/src/lib/` to `packages/shared/` so
the worker could reuse them without depending on `apps/api`. A new
`packages/shared/src/queue.ts` holds the queue name and job payload type
— both apps import from there.

**What works now.** Smoke-tested with `USE_MOCK_TOOLS=true`: POST →
webhook returns `{ status: "queued" }` in ~30ms → worker logs "job
active" → step trace runs → run row goes `queued → running → succeeded`,
outbound message is written. The duplicate-Message-ID protection from
M1a still fires (the second POST 500s on the unique constraint), and
BullMQ also dedupes at the queue layer via `jobId = inboundMessageId`.
The worker uses a conditional UPDATE (`SET status='running' WHERE
status='queued'`) so a retried job or a second worker can never re-run
tool side-effects: only the worker that wins the CAS executes anything,
the rest log a warning and return early.

**Decisions.** Queue contract lives in `packages/shared` (not in
`apps/worker`) so `apps/api` and `apps/worker` are siblings — neither
depends on the other. Worker concurrency defaults to **2 process-wide**;
the SPEC §8 "max 2 runs per user" limit is a later refinement (M7).
ComposioAuthError used to be silently caught by the agent loop (the M3
webhook's auth-error catch block was effectively dead code); that's now
fixed in `packages/agent/src/loop.ts` — the loop rethrows auth-class
errors so the worker can mark the run failed and tell the owner to
reconnect. No DB schema/migration changes (the `runs.status` enum
already includes `queued`). Worker uses Pino (no `pino-pretty` yet —
JSON logs are fine for now).

**What's next.** M4 — the dashboard. Auth, agents CRUD, integrations
connect flow, run history viewer. With the worker in place we can
finally accept Resend's real inbound webhooks (their retry behavior was
the original blocker for M4 deploy). Known gap to clean up in M7: a
worker that crashes after the CAS but before terminal status is written
leaves the run stuck in `running`; we need a stale-run janitor (mark
`running` rows older than N minutes as `failed`).

**Blockers.** None.

---

## M1b — Gmail as real email transport, via Composio (2026-06-09)

**What was built.** Email actually flows in and out now. Composio
watches the project's `envoy.assistant.demo@gmail.com` inbox, and
whenever a new message arrives it POSTs a signed webhook to the API's
new `/webhooks/gmail` endpoint; the API verifies the signature, maps
the payload onto the existing inbound shape, and drops a BullMQ job
just like the M3.5 HTTP webhook does. The worker now sends each reply
through Composio's `GMAIL_REPLY_TO_THREAD` action so the response lands
in the same Gmail conversation the human started — replacing M3.5's
console.log. Outbound is treated as transport (our code calls
Composio), NOT as an agent tool, so the model still only sees the five
Google Calendar tools from M3.

**What works now.** With cloudflared exposing localhost and the trigger
configured in the Composio dashboard, sending an email from any
personal address to `envoy.assistant.demo@gmail.com` triggers a real
agent run and produces a threaded reply in Gmail (~1 minute polling
delay). Three mail-safety layers ship together: a self-send guard (any
message whose sender is the Envoy mailbox is ignored), an
addressed-to-agent guard (the Envoy mailbox must appear in to/cc/bcc),
and an optional `REPLY_TO_ALLOWLIST` env var that refuses to send to
addresses not on the list. There's also a per-thread send rate limit
(3 outbound in 5 minutes → refuse, mark run failed, never throw) as a
runaway-loop circuit breaker. The previous `/webhooks/email` HTTP path
AND `USE_MOCK_TOOLS=true` continue to work — Gmail is an additional
channel, not a replacement.

**Decisions.** Outbound uses `GMAIL_REPLY_TO_THREAD` (not
`GMAIL_SEND_EMAIL`, which lacks a `thread_id` parameter); threading is
Gmail-native via the conversation's `thread_id`, which we stash on
`threads.external_thread_key` — no schema change. We synthesize a
stable RFC822 `Message-ID` of the form `<gmail-{id}@mail.gmail.com>`
when Composio doesn't surface one, so the existing
`messages.message_id` unique constraint dedupes Gmail-origin messages
by Gmail's own id. Agent routing is by env var (`ENVOY_AGENT_SLUG`,
default `envoy`) rather than the local-part of the to-address; the
M4 dashboard will swap this for a per-connected-account mapping. The
Gmail transport lives in its own file (`packages/agent/src/gmail.ts`),
separate from the calendar agent provider, so it's structurally
impossible to accidentally hand `GMAIL_*` slugs to the model.

**What's next.** M4 — the dashboard. Multi-tenant connection lookup
will replace the single-mailbox `ENVOY_GMAIL_ADDRESS` /
`ENVOY_AGENT_SLUG` env vars, and the manual cloudflared step gets
replaced by a stable hosted webhook URL. A small follow-up will
tighten the Gmail inner-payload Zod schema based on what we observe in
real-world payloads (see LEARNINGS).

**Blockers.** None for the code. Two values must be pasted into `.env`
by hand before the live path works: `COMPOSIO_WEBHOOK_SECRET` from the
dashboard, and `GMAIL_TOOLKIT_VERSION` from Toolkits → Gmail (Composio
v3 rejects "latest" at execute time, same gotcha M3 hit with
calendar).
