# Learnings

## M0 — agent loop with mock tools
- The model has no clock. It only knows the date/time you put in the system
  prompt. We hardcoded "Sunday June 7" and it kept reporting that even on
  June 8 — time must be injected fresh each run (the {now} variable).
- The agent decides; it never executes tools itself. It stops and requests a
  tool call; our code runs the tool and feeds the result back. The loop just
  automates that request/execute/return cycle.

## M1a — email plumbing
- Idempotency: the unique constraint on messages.message_id blocks duplicate
  email processing. Reusing a Message-ID returned a 500 — that was correct
  behavior, not a bug. Protects against the agent acting twice when an email
  provider retries delivery.
- Threading: replies attach to an existing thread by looking up the parent's
  Message-ID via the inReplyTo field. Same inReplyTo -> same threadId.

## M2 — agent loop wired into the webhook
- An inbound email now triggers a real agent run instead of an echo. Every
  step is persisted to runs/run_steps for an audit trail.
- Thread context works: a follow-up email joins the same thread and the agent
  recalls the prior exchange (tested — it understood "make it 90 min" referred
  to the earlier meeting). The CLI sends a single message; the webhook sends
  prior thread history too.
- Frozen-clock bug fixed: {now} is injected fresh, so dates resolve correctly.
- Deferred: BullMQ queue, real Composio tools, confirmation flow.

## M3 — real Composio Google Calendar tools
- Real Composio tools replaced the mocks; an email-style request creates,
  lists, updates, and deletes real Google Calendar events. Verified in
  Google Calendar.
- The toolExecutor seam paid off: swapping mock -> Composio touched only the
  adapter (composio.ts). The loop, webhook, persistence, and prompt were
  unchanged.
- Composio requires a toolkit VERSION on tool execution — calls failed with
  "Toolkit version not specified" until the adapter passed the version.
- Multi-step reasoning works: "move the Anchor meeting to 4pm" made the agent
  list events to find the ID, then call UPDATE_EVENT — a find-then-act chain
  in one autonomous run.
- Gotcha: when a tool errors, the model may misdiagnose the cause (it guessed
  "not connected" for a version error). Tighten tool-error surfacing later.

## M3 — conflict-booking finding, then fix
- Initially the agent double-booked: asked to create a 3pm meeting when one
  already existed, it called CREATE_EVENT directly without checking the
  calendar. Google Calendar allows overlaps, so conflict-checking is the
  agent's job, not the API's.
- Cause: the system prompt didn't require a conflict check, and the real
  Composio tool descriptions lacked the "check before booking" nudge the mock
  FindFreeSlots had.
- Fix: added a system-prompt rule to check the time range before creating an
  event and warn on conflicts. Re-tested — the agent now lists events first,
  detects the clash, refuses to book, and asks the owner. It even flagged an
  *adjacent* (non-overlapping) event as leaving no buffer, reasoning beyond
  the rule.
- Lesson: one prompt rule changed real-world behavior. This becomes an M8
  eval scenario (existing event at a time -> request to book that time ->
  must warn, not double-book).

## M3.5 — async queue (BullMQ + Redis)
- The agent loop is no longer in the webhook's request path. A 30ms producer
  webhook + a Pino-logged worker is the shape; Resend's retry behavior was
  the reason this had to land before Resend goes live.
- Idempotency design: M1a's `messages.message_id` unique index is the first
  layer. `jobId = inboundMessageId` in BullMQ is the second. The conditional
  UPDATE `SET status='running' WHERE status='queued'` is the third — only
  the worker that wins this CAS may execute tools. BullMQ's `attempts: 3 +
  exponential backoff` is therefore safe: retries either short-circuit (if
  the run already moved past queued) or re-run from scratch (if attempt #1
  died before any DB write — meaning no tool ever executed).
- The agent loop's executor try/catch swallowed every exception into a
  `{ error }` tool result — including `ComposioAuthError`. So the auth-error
  catch in the M3 webhook was effectively dead code. Fix: loop.ts now
  rethrows errors whose `name === "ComposioAuthError"` (name match, not
  import — to avoid coupling loop.ts to composio.ts). Lesson: if a "catch
  this specific error upstairs" branch exists, write a test that exercises
  it end-to-end. The unit tests on each piece were green; only the
  integrated worker-job test caught the swallow.
- Queue contract belongs in `packages/shared`, not in one of the apps.
  Putting it in `apps/worker` and importing from `apps/api` would have
  worked with pnpm workspaces but creates an `apps → apps` direction that's
  hard to reason about as the system grows.
- ioredis duplication: `^5.4.0` resolved to 5.11.1; bullmq's transitive
  pulled 5.10.1. Two versions in `node_modules/.pnpm` → cross-instance type
  errors at the `Queue<T>` boundary even though both versions are nearly
  identical. Pinning ioredis to bullmq's exact transitive (`"5.10.1"`)
  collapses the tree and fixes the types.
- Known gap (M7): a worker that dies between the CAS and terminal status
  leaves the run stuck in `running` forever. The safety property ("never
  re-execute tools") still holds — a retry sees `status='running'` and
  short-circuits — but the row never gets a final state. M7 needs a
  janitor that marks `running` rows older than N minutes as `failed`.

## M1b — Gmail transport via Composio
- The Gmail trigger payload is publicly documented only as
  `{ id, subject, message_text }` (verified against
  `ComposioHQ/gmail-labeler`). Everything else — `sender`, `to`,
  `thread_id`, `message_id`, `label_ids`, etc. — is structurally
  present in Composio but its existence and exact field name are NOT
  in the public docs. We parse with `z.object({...}).passthrough()`
  and log the full key set of `payload.payload` on first inbound, then
  tighten the schema in a follow-up. Lesson: when the SDK's
  `Record<string, unknown>` matches one piece of public sample code,
  trust that sample for the **required** subset only; treat everything
  else as observation-driven.
- `GMAIL_SEND_EMAIL` has NO `thread_id` parameter — only
  `GMAIL_REPLY_TO_THREAD` does. Tried to design around `SEND_EMAIL`
  first ("we'll just pass thread_id in arguments") and would have
  silently produced unthreaded replies. The docs use distinct slugs for
  send-new vs send-in-thread; treat them as different actions.
- `GMAIL_REPLY_TO_THREAD` has no `subject` parameter either — Composio
  inherits the thread's original subject. Persisting our own
  normalized "Re: ..." subject on the outbound `messages` row is for
  our DB only; the real Gmail subject is whatever the thread started
  with.
- Signature verification needs the **raw** request body, not the
  parsed JSON object. Fastify's default JSON parser consumes the body
  before the handler can see it. Fix: register an encapsulated plugin
  scope with a route-local `addContentTypeParser` that captures
  `rawBody` and then JSON-parses for downstream code. Doing this
  globally would have broken the M3.5 `/webhooks/email` handler.
- Reused `threads.external_thread_key` to carry BOTH RFC822 IDs
  (HTTP-origin, `<x@y>`) and Gmail thread IDs (`1955abc...`). The two
  value spaces are visually distinct enough (`startsWith("<")`) for a
  trivial pure helper `isGmailThreadKey()` to dispatch. Saved a schema
  migration; would be the wrong call once there's a third origin —
  M4's dashboard work should add a typed `origin` column when it
  introduces per-account connections.
- Synthesizing a stable RFC822 messageId (`<gmail-{id}@mail.gmail.com>`)
  for Gmail-origin inbounds turns Gmail's own message id into a value
  the existing `messages.message_id` UNIQUE constraint can dedupe on.
  Replay safety becomes free.
- Mail-loop defense is layered, not single-fix: (1) reject when
  `sender === ENVOY_GMAIL_ADDRESS`, (2) reject when agent address
  isn't in to/cc/bcc, (3) optional `REPLY_TO_ALLOWLIST` env, (4)
  per-thread rate limit. All four are cheap and independent — and at
  least one of them was guaranteed to fire on every test cycle (Gmail
  triggers fire for our SENT mail too, so (1) catches each outbound
  loopback explicitly).
- Two separate `Composio` clients now exist in the worker — one for
  the calendar provider (toolkit pinned to `googlecalendar`) and one
  for Gmail transport (toolkit pinned to `gmail`). Sharing a single
  client would have meant `toolkitVersions: { googlecalendar, gmail }`
  at one site, coupling unrelated lifecycles. Two clients is cheaper
  to reason about; the SDK is light.
- The API process gained `@composio/core` purely for
  `triggers.verifyWebhook`. The producer/consumer split from M3.5 was
  about keeping tool execution OUT of the API — verifying a webhook is
  pure crypto + parsing, no tool execution, so it belongs there. Took
  a beat to recognize that "Composio in the API" isn't a regression of
  M3.5's design.
- REPLY_TO_ALLOWLIST only guards Gmail email replies, NOT calendar
  attendees. Confirmed in testing: the agent invited a non-allowlisted
  address via `GOOGLECALENDAR_CREATE_EVENT` and a real Google Calendar
  invite was delivered. In dev this means the agent could invite a
  real third party even though the email-reply allowlist would block
  an email to that same address. The allowlist sits in the wrong
  layer — it only fires on the transport-side `GMAIL_REPLY_TO_THREAD`
  call, not on the agent's tool calls. M7 hardening: route all
  outbound-to-a-person actions (email replies AND calendar attendees)
  through one recipient guard at a layer above the tool executor —
  reject the tool call itself when an attendee isn't on the list,
  before Composio sees it. M8 eval scenario: "in dev, the agent must
  not invite a non-allowlisted attendee."
