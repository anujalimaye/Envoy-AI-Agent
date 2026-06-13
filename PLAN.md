# PLAN — Milestone M1b (Gmail as real email transport via Composio)

## Context

M0–M3.5 are complete: agent loop, email-shaped DB schema, async BullMQ
worker, real Composio Google Calendar tools. Inbound is currently a manual
HTTP POST to `/webhooks/email`; outbound is `console.log`. M1b replaces
both with **Composio's Gmail integration** — free, no domain, no Resend.

- **Inbound**: a new `POST /webhooks/gmail` receives Composio's
  `GMAIL_NEW_GMAIL_MESSAGE` trigger payload, verifies the signature, maps
  to our existing inbound-email shape, and enqueues the same BullMQ
  `agent-run` job M3.5 produces.
- **Outbound**: the worker's `console.log` is replaced by a call to
  Composio's `GMAIL_REPLY_TO_THREAD` action. This is **transport**, not an
  agent decision — Gmail send NEVER appears in the model's tool list.

Pre-existing `/webhooks/email` HTTP path and `USE_MOCK_TOOLS=true` paths
keep working — Gmail is an additional inbound/outbound source. The user
runs `cloudflared` and configures the dashboard trigger by hand; this
plan does not touch the Composio dashboard programmatically.

## Composio v3 facts (verified)

- Trigger slug: `GMAIL_NEW_GMAIL_MESSAGE` (confirmed in
  `ComposioHQ/gmail-labeler`).
- Signature verification via SDK: `composio.triggers.verifyWebhook({ id,
  payload, signature, timestamp, secret, tolerance? })` returns
  `{ version, payload: IncomingTriggerPayload, rawPayload }`. Throws
  `ComposioWebhookSignatureVerificationError` on bad signature,
  `ComposioWebhookPayloadError` on bad shape. Headers Composio sends:
  `webhook-id`, `webhook-signature` (`v1,base64...`), `webhook-timestamp`
  (Unix seconds). HMAC-SHA256 over `${msgId}.${timestamp}.${rawBody}`.
  **Verification needs the raw request body** — Fastify's default JSON
  parser would consume it; we must route around that.
- `IncomingTriggerPayload` (V3 — confirmed from `.d.mts`):

  ```
  { id, uuid, triggerSlug, toolkitSlug, userId,
    payload?: Record<string, unknown>,   // Gmail message fields
    originalPayload?: Record<string, unknown>,
    metadata: { id, uuid, toolkitSlug, triggerSlug, triggerConfig,
                triggerData?, connectedAccount: { id, uuid, authConfigId,
                authConfigUUID, userId, status } } }
  ```

- Inner `payload` fields confirmed for Gmail: `id` (Gmail message id),
  `subject`, `message_text`. Other fields (`sender`, `to`, `thread_id`,
  RFC822 `message_id`/`in_reply_to`/`references`, `label_ids`) are
  **unconfirmed in public docs**; we parse defensively with
  `.passthrough()` and tighten the schema after the first real payload.
- Send actions:
  - `GMAIL_SEND_EMAIL` — `{ recipient_email, subject, body, is_html, cc,
    bcc, attachment, user_id, from_email, extra_recipients }`. NO
    `thread_id`. We do **not** use this for M1b replies.
  - `GMAIL_REPLY_TO_THREAD` — `{ thread_id (REQUIRED), recipient_email,
    message_body, is_html, cc, bcc, attachment, user_id, extra_recipients }`.
    No `subject` (Composio reuses the thread's subject). **This is the
    action we use for every outbound reply.**
- Toolkit version pinning: same as calendar; `tools.execute` rejects
  "latest". User reads `gmail:` version from the dashboard.

## Dashboard state (already done; do NOT do in code)

- Gmail auth config `ac_muIQNpZxYkOX` (OAuth2 Composio-managed).
- Gmail account `envoy.assistant.demo@gmail.com` connected as
  `ca_3lB73L1XmhcZ`.
- `COMPOSIO_USER_ID = pg-test-1e09a48e-f971-4fc0-8183-46982f6a2455`
  (same entity as calendar).
- User runs `cloudflared tunnel --url http://localhost:3000` and pastes
  the tunnel URL + webhook secret into the dashboard by hand.

## Confirmed design decisions

1. **Agent routing**: add `ENVOY_AGENT_SLUG=envoy` env var (default
   `envoy`). The Gmail webhook resolves the target agent by env var, not
   by the inbound `to`-address local-part. The seed agent's slug stays
   `envoy`. M4's dashboard work will replace this with a per-connected-
   account mapping.
2. **Safety layers — all three ship in M1b:**
   - Loop guard A: ignore if derived `from === ENVOY_GMAIL_ADDRESS`
     (case-insensitive).
   - Loop guard B: ignore if `ENVOY_GMAIL_ADDRESS` is NOT in
     `to`/`cc`/`bcc`.
   - `REPLY_TO_ALLOWLIST` (optional comma-separated env). If set,
     `GMAIL_REPLY_TO_THREAD` refuses to send to addresses not on the
     list; logs warn + marks the run failed (no half-send).
   - **Per-thread send rate limit**: before each Gmail send, count
     outbound messages on the same thread with `created_at > now() - 5min`;
     refuse if `>= 3`. Circuit breaker against a runaway loop.

---

## 1. Adapter / packages-level structure

New file **`packages/agent/src/gmail.ts`**, separate from `composio.ts`,
because Gmail send is transport (our code calls it), not an agent tool.

Public surface:

```ts
export const GMAIL_TOOLKIT_VERSION = "<from-dashboard>";

export interface SendReplyArgs {
  threadId: string;
  recipientEmail: string;
  messageBody: string;
  cc?: string[];
  bcc?: string[];
}

export type SendReplyResult =
  | { ok: true; data: Record<string, unknown>; logId?: string }
  | { ok: false; error: string };

export interface GmailTransport {
  sendReply(args: SendReplyArgs): Promise<SendReplyResult>;
}

export function createGmailTransport(opts): GmailTransport;
export function mockGmailTransport(): GmailTransport;
```

Internals: a separate `new Composio({ apiKey, toolkitVersions: { gmail:
toolkitVersion } })`. `sendReply` calls
`sdk.tools.execute("GMAIL_REPLY_TO_THREAD", { userId, arguments: { thread_id,
recipient_email, message_body, is_html: false, cc?, bcc? } })`. Throws
`ComposioAuthError` (reused from `composio.ts`) on auth-shaped errors.

## 2. Inbound webhook — `apps/api/src/routes/webhooks-gmail.ts`

- Raw body via route-local `addContentTypeParser` inside an encapsulated
  plugin scope.
- Verify with `composio.triggers.verifyWebhook(...)` using rawBody.
- Defensive Zod for inner payload (`id`, `subject`, `message_text`
  required; everything else optional with `.passthrough()`).
- Mapping rules:
  - `from`: `payload.sender` → `payload.from` → 400.
  - `to`: `payload.to` → `env.ENVOY_GMAIL_ADDRESS`.
  - `subject`, `bodyText`: directly.
  - `messageId`: `payload.message_id` if `<...>`-shaped, else
    `<gmail-${payload.id}@mail.gmail.com>`.
- Thread lookup by `threads.external_thread_key = payload.thread_id`.
  Helper `isGmailThreadKey(s) = s && !s.startsWith("<")`.
- Mail-loop guards before any DB write; respond 200 with `{ ignored }`.
- Idempotency: BullMQ `jobId` + `messages.message_id` UNIQUE constraint
  (catch 23505 → 200 `{ deduped: true }`).
- Resolve agent by `env.ENVOY_AGENT_SLUG`.

## 3. Outbound via `GMAIL_REPLY_TO_THREAD`

- `apps/worker/src/index.ts`: construct `gmailTransport` (mock if
  `USE_MOCK_TOOLS`).
- `run-agent-job.ts` `persistOutboundReply`: insert DB row first, then
  dispatch on `isGmailThreadKey(thread.externalThreadKey)`.
- Pre-flight checks: allowlist, then per-thread rate limit (count
  outbound rows on the same thread in the last 5 minutes; refuse if
  `>=3`). Failures mark the run failed, set
  `headers.gmail.sendFailed = "<reason>"`, return `{ status:
  "send_failed" }` — never throw.
- Composio call with the exact `arguments` shape from PLAN.
- Auth failure: log warn, mark run failed, return — no second outbound
  attempted.

## 4. Env vars

- `apps/api`: `COMPOSIO_API_KEY`, `COMPOSIO_WEBHOOK_SECRET`,
  `ENVOY_GMAIL_ADDRESS`, `ENVOY_AGENT_SLUG`.
- `apps/worker`: `ENVOY_GMAIL_ADDRESS`, `REPLY_TO_ALLOWLIST` (transforms
  to `string[] | null`), `GMAIL_TOOLKIT_VERSION` (optional override).
- `.env.example` documents each var.

## 5. Files (delta)

**Create**
- `packages/agent/src/gmail.ts`
- `packages/agent/src/gmail.test.ts`
- `apps/api/src/routes/webhooks-gmail.ts`
- `apps/api/src/routes/webhooks-gmail.test.ts`

**Modify**
- `packages/agent/src/index.ts` (exports)
- `apps/api/{package.json, src/env.ts, src/server.ts}`
- `apps/worker/src/{env.ts, index.ts, run-agent-job.ts, run-agent-job.test.ts}`
- `.env.example`, `README.md`, `docs/PROGRESS.md`, `docs/LEARNINGS.md`

**Leave alone**
- `packages/db/schema.ts` + migrations (no schema change).
- `packages/shared/src/{email.ts, queue.ts}`.
- `packages/agent/src/{loop, prompt, tools, composio, cli}.ts`.
- `apps/api/src/routes/webhooks-email.ts`.

## 6. Tests

- `gmail.test.ts` (~5): exact `tools.execute` call shape, success,
  failure, auth error, cc/bcc passthrough.
- `webhooks-gmail.test.ts` (~9): happy path, invalid signature, stale
  timestamp, replay dedupe, both loop guards, messageId synthesis,
  thread reuse + creation.
- `run-agent-job.test.ts` (+5): Gmail thread → sendReply; HTTP thread →
  console only; mock path; allowlist rejection; rate-limit rejection.

## 7. Verification

Typecheck + tests green. Mocked end-to-end via signed POST to
`/webhooks/gmail` lands a synthesized `<gmail-...>` row, run succeeds,
mock transport "sends". Real end-to-end via cloudflared + dashboard
trigger lands a threaded reply in the user's personal Gmail.

## 8. README — Gmail setup section

Numbered steps: install cloudflared, run tunnel, enable
`GMAIL_NEW_GMAIL_MESSAGE` trigger in Composio dashboard, paste tunnel
URL `+ /webhooks/gmail`, copy webhook secret, paste env vars, send a
test email from a personal account.

## 9. Open empirical questions (resolved on first real run)

- Full field set of `payload.payload` for Gmail trigger (only `id`,
  `subject`, `message_text` confirmed in docs).
- `from` vs `sender` field name. Fail-closed.
- Whether `thread_id` is always present.
- Response data shape of `GMAIL_REPLY_TO_THREAD`.
- Current `GMAIL_TOOLKIT_VERSION` string from the dashboard.

The webhook handler logs the full payload key set on first verified
inbound; the schema is tightened in a small follow-up.

## 10. Risks

- Mail loop — defended by three layers + allowlist.
- Wrong-thread reply — `thread_id` set exactly once per thread.
- Real third-party email — allowlist enforces in dev.
- Side-effects on auth failure — log + fail; no retry.
- Secret exposure — `.env` gitignored; never logged.
- `@composio/core` added to API process for `verifyWebhook` only.
