import type { Composio } from "@composio/core";
import {
  agents,
  type Database,
  messages,
  runs,
  threads,
} from "@envoy/db";
import { type AgentRunJobData } from "@envoy/shared";
import type { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

/**
 * Inbound webhook for Composio's `GMAIL_NEW_GMAIL_MESSAGE` trigger.
 *
 * Flow:
 *  1. Verify the HMAC signature using the RAW request body
 *     (Fastify's default JSON parser would consume the body; we use a
 *     route-local content parser that captures rawBody first).
 *  2. Parse the inner `payload` defensively (only `id`, `subject`,
 *     `message_text` are confirmed in public docs; everything else is
 *     `.passthrough()`).
 *  3. Apply mail-loop guards BEFORE touching the DB.
 *  4. Resolve the target agent by `env.ENVOY_AGENT_SLUG` (NOT by
 *     parsing the local-part of `to:` — Gmail-origin webhooks don't
 *     have a domain we control).
 *  5. Look up the thread by Gmail `thread_id` stored on
 *     `threads.external_thread_key`; create if missing.
 *  6. Insert the inbound `messages` row with a synthesized RFC822
 *     `messageId` (`<gmail-{id}@mail.gmail.com>`) so the existing
 *     unique constraint dedupes Gmail-origin messages by Gmail's id.
 *  7. Insert `runs` (status='queued') and `queue.add` with
 *     `jobId = synthesizedMessageId`.
 */

export interface GmailWebhookDeps {
  db: Database;
  queue: Queue<AgentRunJobData>;
  composio: Composio;
  env: {
    COMPOSIO_WEBHOOK_SECRET: string;
    ENVOY_GMAIL_ADDRESS: string;
    ENVOY_AGENT_SLUG: string;
  };
}

// Confirmed inner payload fields for GMAIL_NEW_GMAIL_MESSAGE:
//   id, subject, message_text  (from ComposioHQ/gmail-labeler).
// Everything else is treated as optional + passthrough until we
// observe the real payload in production logs.
const gmailInnerPayloadSchema = z
  .object({
    id: z.string().min(1),
    subject: z.string().default(""),
    message_text: z.string().default(""),
    sender: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    cc: z.union([z.string(), z.array(z.string())]).optional(),
    bcc: z.union([z.string(), z.array(z.string())]).optional(),
    thread_id: z.string().optional(),
    message_id: z.string().optional(),
    in_reply_to: z.string().optional(),
    references: z.union([z.string(), z.array(z.string())]).optional(),
    label_ids: z.array(z.string()).optional(),
  })
  .passthrough();

type GmailInnerPayload = z.infer<typeof gmailInnerPayloadSchema>;

interface RawBodyRequest extends FastifyRequest {
  rawBody?: string;
}

export async function registerGmailWebhook(
  app: FastifyInstance,
  deps: GmailWebhookDeps,
): Promise<void> {
  // Encapsulated plugin scope so the rawBody-capturing content parser
  // does NOT affect the existing `/webhooks/email` route.
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (req, body, done) => {
        try {
          const text = typeof body === "string" ? body : body.toString("utf8");
          (req as RawBodyRequest).rawBody = text;
          done(null, text.length === 0 ? {} : JSON.parse(text));
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );

    scope.post("/webhooks/gmail", async (request, reply) => {
      const rawBody = (request as RawBodyRequest).rawBody ?? "";

      const headerId = headerString(request, "webhook-id");
      const headerSignature = headerString(request, "webhook-signature");
      const headerTimestamp = headerString(request, "webhook-timestamp");

      if (!headerId || !headerSignature || !headerTimestamp) {
        return reply
          .code(400)
          .send({ error: "missing webhook headers" });
      }

      // 1. Verify signature.
      let verified;
      try {
        verified = await deps.composio.triggers.verifyWebhook({
          id: headerId,
          payload: rawBody,
          signature: headerSignature,
          timestamp: headerTimestamp,
          secret: deps.env.COMPOSIO_WEBHOOK_SECRET,
        });
      } catch (err) {
        const name = (err as { name?: string } | null)?.name ?? "";
        const message = err instanceof Error ? err.message : String(err);
        if (name === "ComposioWebhookSignatureVerificationError") {
          request.log.warn(
            { name, message },
            "gmail webhook signature verification failed",
          );
          return reply.code(401).send({ error: "invalid signature" });
        }
        if (name === "ComposioWebhookPayloadError") {
          request.log.warn(
            { name, message },
            "gmail webhook payload could not be parsed",
          );
          return reply.code(400).send({ error: "invalid payload" });
        }
        request.log.error({ err: message }, "verifyWebhook failed");
        return reply.code(500).send({ error: "verification error" });
      }

      // 2. Pull the inner Gmail payload.
      const inner =
        (verified.payload.payload as Record<string, unknown> | undefined) ??
        (verified.payload.originalPayload as
          | Record<string, unknown>
          | undefined) ??
        {};
      const parsed = gmailInnerPayloadSchema.safeParse(inner);
      if (!parsed.success) {
        request.log.warn(
          { issues: parsed.error.issues, keys: Object.keys(inner) },
          "gmail trigger inner payload failed Zod parse",
        );
        return reply
          .code(400)
          .send({ error: "invalid inner payload", issues: parsed.error.issues });
      }
      const payload = parsed.data;

      // Empirical-discovery aid: log the key set of payload.payload once
      // per inbound at info so the M1b "what fields actually show up?"
      // question (PLAN §9) is resolvable from logs.
      request.log.info(
        { keys: Object.keys(inner) },
        "gmail inbound payload key set",
      );

      // 3. Resolve from / addressed-to-agent.
      const derivedFrom = (payload.sender ?? payload.from ?? "").trim();
      if (!derivedFrom) {
        request.log.warn(
          { keys: Object.keys(inner) },
          "could not derive sender from payload — failing closed",
        );
        return reply
          .code(400)
          .send({ error: "could not derive sender (no sender/from field)" });
      }

      const envoyAddr = deps.env.ENVOY_GMAIL_ADDRESS.toLowerCase();
      // Loop guard A: ignore replies from ourselves.
      if (derivedFrom.toLowerCase() === envoyAddr) {
        request.log.info(
          { messageId: payload.id, derivedFrom },
          "gmail inbound ignored: self-send",
        );
        return reply.code(200).send({ ignored: "self-send" });
      }
      // Loop guard B: envoy address must appear in to/cc/bcc.
      const addressedRaw = [
        payload.to ?? "",
        toJoined(payload.cc),
        toJoined(payload.bcc),
      ]
        .join(",")
        .toLowerCase();
      if (!addressedRaw.includes(envoyAddr)) {
        request.log.info(
          { messageId: payload.id, derivedFrom },
          "gmail inbound ignored: not addressed to agent",
        );
        return reply
          .code(200)
          .send({ ignored: "not-addressed-to-agent" });
      }

      // 4. Resolve target agent by env-configured slug.
      const agent = await deps.db.query.agents.findFirst({
        where: eq(agents.slug, deps.env.ENVOY_AGENT_SLUG),
      });
      if (!agent) {
        request.log.error(
          { slug: deps.env.ENVOY_AGENT_SLUG },
          "no agent matches ENVOY_AGENT_SLUG — did you run pnpm db:seed?",
        );
        return reply
          .code(500)
          .send({ error: "envoy agent not configured" });
      }

      // 5. Synthesize an RFC822-style messageId so the existing
      //    messages.message_id unique constraint dedupes Gmail-origin
      //    messages by Gmail's own id even if Composio doesn't surface
      //    the real RFC822 Message-ID header.
      const messageId = synthesizeMessageId(payload);

      // 6. Thread lookup. Gmail-origin threads key on Gmail's thread_id.
      let threadId: string;
      if (payload.thread_id && payload.thread_id.length > 0) {
        const existing = await deps.db.query.threads.findFirst({
          where: eq(threads.externalThreadKey, payload.thread_id),
        });
        threadId = existing
          ? existing.id
          : await createThread(
              deps.db,
              agent.id,
              payload.thread_id,
              payload.subject,
            );
      } else {
        // Defensive: should not happen for Gmail. Fall back to a new
        // one-off thread keyed by the synthesized messageId.
        request.log.warn(
          { gmailId: payload.id },
          "gmail trigger payload missing thread_id — creating one-off thread",
        );
        threadId = await createThread(
          deps.db,
          agent.id,
          messageId,
          payload.subject,
        );
      }

      // 7. Insert inbound message. Catch unique-violation on replay.
      const toEmail = (payload.to ?? deps.env.ENVOY_GMAIL_ADDRESS).trim();
      const referencesArr = toReferencesArray(payload.references);
      let inboundId: string;
      try {
        const [inbound] = await deps.db
          .insert(messages)
          .values({
            threadId,
            messageId,
            direction: "inbound",
            fromEmail: derivedFrom,
            toEmail,
            bodyText: payload.message_text,
            headers: {
              inReplyTo: payload.in_reply_to ?? null,
              references: referencesArr,
              subject: payload.subject,
              gmail: {
                id: payload.id,
                threadId: payload.thread_id ?? null,
                labelIds: payload.label_ids ?? null,
                origin: "gmail",
              },
            },
          })
          .returning();
        if (!inbound) {
          return reply
            .code(500)
            .send({ error: "failed to persist inbound message" });
        }
        inboundId = inbound.id;
      } catch (err) {
        if (isUniqueViolation(err)) {
          request.log.info(
            { messageId, gmailId: payload.id },
            "gmail webhook deduped via messages.message_id unique constraint",
          );
          return reply.code(200).send({ deduped: true, messageId });
        }
        throw err;
      }

      // 8. Insert run + enqueue.
      const [runRow] = await deps.db
        .insert(runs)
        .values({
          agentId: agent.id,
          threadId,
          trigger: "email",
          status: "queued",
          input: payload.message_text,
        })
        .returning();
      if (!runRow) {
        return reply.code(500).send({ error: "failed to create run" });
      }

      await deps.queue.add(
        "agent-run",
        { runId: runRow.id, inboundMessageId: inboundId },
        { jobId: messageId },
      );

      return reply.code(200).send({
        status: "queued",
        threadId,
        inboundMessageId: inboundId,
        runId: runRow.id,
      });
    });
  });
}

/** Pure helper: distinguishes a Gmail thread_id (hex) from an RFC822 Message-ID (`<...>`). */
export function isGmailThreadKey(key: string): boolean {
  return key.length > 0 && !key.startsWith("<");
}

/** Synthesize a stable RFC822-style Message-ID from a Gmail message id. */
export function synthesizeMessageId(payload: {
  id: string;
  message_id?: string;
}): string {
  if (payload.message_id && /^<.+@.+>$/.test(payload.message_id.trim())) {
    return payload.message_id.trim();
  }
  return `<gmail-${payload.id}@mail.gmail.com>`;
}

function headerString(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0];
  return v;
}

function toJoined(value: string | string[] | undefined): string {
  if (!value) return "";
  return Array.isArray(value) ? value.join(",") : value;
}

function toReferencesArray(
  value: string | string[] | undefined,
): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return value
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const constraint = (err as { constraint_name?: string }).constraint_name;
  if (code === "23505") return true;
  if (constraint === "messages_message_id_unique") return true;
  // postgres.js sometimes surfaces it as a string match in message
  const message = err instanceof Error ? err.message : String(err);
  return /messages_message_id_unique|duplicate key/i.test(message);
}

async function createThread(
  db: Database,
  agentId: string,
  externalThreadKey: string,
  subject: string,
): Promise<string> {
  const [row] = await db
    .insert(threads)
    .values({ agentId, externalThreadKey, subject })
    .returning();
  if (!row) throw new Error("failed to create thread");
  return row.id;
}
