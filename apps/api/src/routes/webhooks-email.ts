import { agents, type Database, messages, runs, threads } from "@envoy/db";
import {
  AgentRunJobData,
  inboundEmailSchema,
  parseLocalPart,
} from "@envoy/shared";
import type { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

export interface EmailWebhookDeps {
  db: Database;
  queue: Queue<AgentRunJobData>;
}

export async function registerEmailWebhook(
  app: FastifyInstance,
  deps: EmailWebhookDeps,
): Promise<void> {
  const { db, queue } = deps;

  app.post("/webhooks/email", async (request, reply) => {
    const parsed = inboundEmailSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "invalid payload", issues: parsed.error.issues });
    }
    const email = parsed.data;

    const slug = parseLocalPart(email.to);
    if (!slug) {
      return reply.code(400).send({ error: "could not parse recipient" });
    }

    const agent = await db.query.agents.findFirst({ where: eq(agents.slug, slug) });
    if (!agent) {
      return reply.code(404).send({ error: "no such agent", slug });
    }

    let threadId: string;
    if (email.inReplyTo) {
      const parent = await db.query.messages.findFirst({
        where: eq(messages.messageId, email.inReplyTo),
      });
      threadId = parent
        ? parent.threadId
        : await createThread(db, agent.id, email.messageId, email.subject);
    } else {
      threadId = await createThread(db, agent.id, email.messageId, email.subject);
    }

    const [inbound] = await db
      .insert(messages)
      .values({
        threadId,
        messageId: email.messageId,
        direction: "inbound",
        fromEmail: email.from,
        toEmail: email.to,
        bodyText: email.bodyText,
        headers: {
          inReplyTo: email.inReplyTo ?? null,
          references: email.references ?? [],
          subject: email.subject,
        },
      })
      .returning();

    if (!inbound) {
      return reply.code(500).send({ error: "failed to persist inbound message" });
    }

    // Create the run in 'queued' state. The worker flips it to 'running'
    // on pickup via a conditional UPDATE; this is the idempotency seam
    // that prevents BullMQ retries from re-executing tools (see
    // apps/worker/src/run-agent-job.ts).
    const [runRow] = await db
      .insert(runs)
      .values({
        agentId: agent.id,
        threadId,
        trigger: "email",
        status: "queued",
        input: email.bodyText,
      })
      .returning();
    if (!runRow) {
      return reply.code(500).send({ error: "failed to create run" });
    }

    // jobId = inbound Message-ID. BullMQ deduplicates `add()` calls with
    // the same jobId — defence-in-depth with the existing
    // messages.message_id unique constraint.
    await queue.add(
      "agent-run",
      { runId: runRow.id, inboundMessageId: inbound.id },
      { jobId: email.messageId },
    );

    return reply.code(200).send({
      threadId,
      inboundMessageId: inbound.id,
      runId: runRow.id,
      status: "queued",
    });
  });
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
