import type Anthropic from "@anthropic-ai/sdk";
import {
  buildSystemPrompt,
  ComposioAuthError,
  runAgentLoop,
  type ComposioToolProvider,
  type GmailTransport,
  type RunLoopResult,
} from "@envoy/agent";
import {
  agents,
  type Agent,
  type Database,
  messages,
  type Message,
  type Run,
  runSteps,
  runs,
  threads,
  users,
} from "@envoy/db";
import {
  buildReferencesChain,
  generateMessageId,
  mapThreadToMessages,
  normalizeReplySubject,
  type AgentRunJobData,
} from "@envoy/shared";
import { and, asc, eq, gte } from "drizzle-orm";
import type { Logger } from "pino";

export interface RunAgentJobDeps {
  db: Database;
  anthropic: Anthropic;
  toolProvider: ComposioToolProvider;
  gmailTransport: GmailTransport;
  env: {
    AGENT_EMAIL_DOMAIN: string;
    DEFAULT_TIMEZONE: string;
    ENVOY_GMAIL_ADDRESS: string;
    REPLY_TO_ALLOWLIST: string[] | null;
    USE_MOCK_TOOLS: boolean;
  };
  log: Logger;
}

export type RunAgentJobResult =
  | { status: "succeeded"; runId: string; iterations: number; toolCalls: number }
  | { status: "auth_error"; runId: string }
  | { status: "send_failed"; runId: string; reason: string }
  | { status: "skipped"; runId: string; reason: string };

/**
 * Execute one agent run end-to-end.
 *
 * Idempotency: a conditional UPDATE flips runs.status from 'queued' to
 * 'running'. Only the worker that wins that CAS gets to execute tools.
 * Retried jobs (BullMQ attempts) and a second worker seeing the same job
 * find status ≠ 'queued' and return { status: 'skipped' } without doing
 * anything. This is what protects against re-running tool side-effects.
 *
 * Known gap (logged as a warning when it could happen): if the worker
 * crashes after the CAS but before terminal status is written, the run
 * stays 'running' forever. A stale-run janitor lands in M7.
 */
export async function runAgentJob(
  data: AgentRunJobData,
  deps: RunAgentJobDeps,
): Promise<RunAgentJobResult> {
  const { db, anthropic, toolProvider, env, log } = deps;

  // 1. CAS: only the worker that flips queued → running gets to run the loop.
  const claimed = await db
    .update(runs)
    .set({ status: "running", startedAt: new Date() })
    .where(and(eq(runs.id, data.runId), eq(runs.status, "queued")))
    .returning();
  const run = claimed[0];
  if (!run) {
    log.warn(
      { runId: data.runId },
      "run not in 'queued' state — skipping (BullMQ retry or already processed)",
    );
    return { status: "skipped", runId: data.runId, reason: "not_queued" };
  }

  if (!run.threadId) {
    log.error({ runId: run.id }, "run has no threadId — cannot proceed");
    await markFailed(db, run.id, "run has no threadId");
    return { status: "skipped", runId: run.id, reason: "no_thread" };
  }

  // 2. Load context.
  const agent = await db.query.agents.findFirst({ where: eq(agents.id, run.agentId) });
  if (!agent) throw new Error(`agent ${run.agentId} not found`);
  const owner = await db.query.users.findFirst({ where: eq(users.id, agent.userId) });
  if (!owner) throw new Error(`user ${agent.userId} not found`);
  const inbound = await db.query.messages.findFirst({
    where: eq(messages.id, data.inboundMessageId),
  });
  if (!inbound) throw new Error(`inbound message ${data.inboundMessageId} not found`);
  const thread = await db.query.threads.findFirst({
    where: eq(threads.id, run.threadId),
  });
  if (!thread) throw new Error(`thread ${run.threadId} not found`);

  const prior = await db.query.messages.findMany({
    where: eq(messages.threadId, run.threadId),
    orderBy: [asc(messages.createdAt)],
    limit: 20,
  });
  const conversation = mapThreadToMessages(prior);

  const systemPrompt = buildSystemPrompt({
    agent: { name: agent.name, role: agent.role, instructions: agent.instructions },
    user: { name: owner.name, email: owner.email },
    now: new Date(),
    timezone: env.DEFAULT_TIMEZONE,
  });

  // 3. Run the loop, persisting each step before continuing.
  let stepIdx = 0;
  let result: RunLoopResult;
  try {
    result = await runAgentLoop({
      anthropic,
      systemPrompt,
      tools: toolProvider.tools,
      toolExecutor: toolProvider.executor,
      messages: conversation,
      onStep: async (step) => {
        await db.insert(runSteps).values({
          runId: run.id,
          idx: stepIdx,
          type: step.type,
          toolUseId: step.toolUseId ?? null,
          toolName: step.toolName ?? null,
          toolInput: (step.toolInput as object | undefined) ?? null,
          toolOutput: (step.toolOutput as object | undefined) ?? null,
          text: step.text ?? null,
        });
        stepIdx += 1;
      },
    });
  } catch (err) {
    if (err instanceof ComposioAuthError) {
      const userMsg =
        `Google Calendar isn't connected (or the connection has expired) for this agent. ` +
        `Please reconnect it in the Composio dashboard and try again. (tool: ${err.toolName})`;
      log.warn(
        { runId: run.id, toolName: err.toolName, err: err.message },
        "composio auth error",
      );
      await db
        .update(runs)
        .set({
          status: "failed",
          error: `composio auth: ${err.message}`,
          output: userMsg,
          finishedAt: new Date(),
        })
        .where(eq(runs.id, run.id));
      await persistOutboundReply({
        db,
        log,
        env: deps.env,
        gmailTransport: deps.gmailTransport,
        inbound,
        agent,
        thread,
        run,
        replyBody: userMsg,
        tag: "composio_auth_error",
        iterations: 0,
        toolCalls: 0,
        hitIterationCap: false,
        hitToolCallCap: false,
      });
      // Do not rethrow — the run completed cleanly (auth-error path).
      // Retrying the BullMQ job would just hit the same auth error and
      // could queue a second outbound reply.
      return { status: "auth_error", runId: run.id };
    }

    // Unknown error: mark failed and rethrow so BullMQ counts the attempt.
    // A retry will see status='failed' (not 'queued') at the CAS step and
    // short-circuit — no double tool execution.
    const message = err instanceof Error ? err.message : String(err);
    log.error(
      { runId: run.id, err: message },
      "agent run failed (may be retried; tools will not re-execute due to CAS guard)",
    );
    await markFailed(db, run.id, message);
    throw err;
  }

  // 4. Success: mark run, write outbound reply.
  const replyBody = result.finalText || "(no reply produced)";
  await db
    .update(runs)
    .set({ status: "succeeded", output: replyBody, finishedAt: new Date() })
    .where(eq(runs.id, run.id));

  const sendResult = await persistOutboundReply({
    db,
    log,
    env: deps.env,
    gmailTransport: deps.gmailTransport,
    inbound,
    agent,
    thread,
    run,
    replyBody,
    tag: "ok",
    iterations: result.iterations,
    toolCalls: result.toolCallCount,
    hitIterationCap: result.hitIterationCap,
    hitToolCallCap: result.hitToolCallCap,
  });

  if (sendResult.status === "send_failed") {
    // Tools already ran. Don't throw (no retry). The run row was just
    // marked succeeded above; downgrade to failed with the send error.
    await db
      .update(runs)
      .set({
        status: "failed",
        error: `gmail send: ${sendResult.reason}`,
        finishedAt: new Date(),
      })
      .where(eq(runs.id, run.id));
    return { status: "send_failed", runId: run.id, reason: sendResult.reason };
  }

  return {
    status: "succeeded",
    runId: run.id,
    iterations: result.iterations,
    toolCalls: result.toolCallCount,
  };
}

async function markFailed(db: Database, runId: string, message: string): Promise<void> {
  await db
    .update(runs)
    .set({ status: "failed", error: message, finishedAt: new Date() })
    .where(eq(runs.id, runId));
}

interface OutboundReplyArgs {
  db: Database;
  log: Logger;
  env: RunAgentJobDeps["env"];
  gmailTransport: GmailTransport;
  inbound: Message;
  agent: Agent;
  thread: { id: string; externalThreadKey: string };
  run: Run;
  replyBody: string;
  iterations: number;
  toolCalls: number;
  hitIterationCap: boolean;
  hitToolCallCap: boolean;
  tag: string;
}

type SendOutcome =
  | { status: "ok" }
  | { status: "send_failed"; reason: string };

/**
 * Persist the outbound `messages` row and dispatch the actual send.
 *
 * Dispatch:
 * - Gmail-shaped thread key (no leading `<`) AND not USE_MOCK_TOOLS →
 *   call `GMAIL_REPLY_TO_THREAD` (after allowlist + per-thread rate-limit
 *   pre-flight). All failures mark the row but never throw — BullMQ must
 *   not retry after tools executed.
 * - Otherwise → M3.5 console.log path (HTTP-origin threads, or
 *   `USE_MOCK_TOOLS=true`).
 */
async function persistOutboundReply(args: OutboundReplyArgs): Promise<SendOutcome> {
  const { db, log, env, inbound, agent, thread, run, replyBody, tag } = args;
  const headers = (inbound.headers ?? {}) as {
    subject?: string;
    references?: string[];
  };
  const inboundSubject = headers.subject ?? "";
  const replySubject = normalizeReplySubject(inboundSubject);
  const replyMessageId = generateMessageId(env.AGENT_EMAIL_DOMAIN);
  const references = buildReferencesChain(headers.references, inbound.messageId);
  const agentEmailDomain = `${agent.slug}@${env.AGENT_EMAIL_DOMAIN}`;

  const useGmail =
    !env.USE_MOCK_TOOLS && isGmailThreadKey(thread.externalThreadKey);
  const via = useGmail ? "gmail" : env.USE_MOCK_TOOLS ? "mock" : "console";
  const fromEmail = useGmail || env.USE_MOCK_TOOLS
    ? env.ENVOY_GMAIL_ADDRESS
    : agentEmailDomain;

  // Resolve the recipient before any side-effect. Gmail-style addresses
  // arrive as `"Display Name <addr@host>"`; strip to the bare addr so the
  // allowlist comparison (and the Composio send call, which doesn't take
  // RFC822 names in `recipient_email`) work on a canonical value.
  const recipient = extractBareEmail(inbound.fromEmail);

  // Pre-flight checks for the real Gmail send path.
  let preflight: SendOutcome = { status: "ok" };
  if (useGmail) {
    if (env.REPLY_TO_ALLOWLIST !== null) {
      const allowed = env.REPLY_TO_ALLOWLIST.includes(recipient);
      if (!allowed) {
        preflight = {
          status: "send_failed",
          reason: `allowlist rejected: ${recipient}`,
        };
        log.warn(
          { runId: run.id, recipient, allowlist: env.REPLY_TO_ALLOWLIST },
          "gmail send refused by REPLY_TO_ALLOWLIST",
        );
      }
    }
    if (preflight.status === "ok") {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
      const recentOutbound = await db.query.messages.findMany({
        where: and(
          eq(messages.threadId, thread.id),
          eq(messages.direction, "outbound"),
          gte(messages.createdAt, fiveMinAgo),
        ),
        limit: 10,
      });
      if (recentOutbound.length >= 3) {
        preflight = {
          status: "send_failed",
          reason: `per-thread rate limit: ${recentOutbound.length} outbound in last 5min`,
        };
        log.warn(
          { runId: run.id, threadId: thread.id, recentOutbound: recentOutbound.length },
          "gmail send refused by per-thread rate limit",
        );
      }
    }
  }

  // Insert the outbound row first (audit trail before transport).
  const gmailHeaders: Record<string, unknown> = {
    threadId: thread.externalThreadKey,
    sentVia: "GMAIL_REPLY_TO_THREAD",
    sendFailed: preflight.status === "send_failed" ? preflight.reason : false,
  };
  await db.insert(messages).values({
    threadId: run.threadId!,
    messageId: replyMessageId,
    direction: "outbound",
    fromEmail,
    toEmail: recipient,
    bodyText: replyBody,
    headers: {
      inReplyTo: inbound.messageId,
      references,
      subject: replySubject,
      gmail: gmailHeaders,
    },
  });

  if (preflight.status === "send_failed") {
    logOutboundConsole({
      tag: `${tag}/${preflight.reason}`,
      via: "blocked",
      run,
      replyMessageId,
      fromEmail,
      recipient,
      replySubject,
      inboundMessageId: inbound.messageId,
      references,
      iterations: args.iterations,
      toolCalls: args.toolCalls,
      replyBody,
    });
    return preflight;
  }

  // Actual send.
  if (useGmail) {
    let result;
    try {
      result = await args.gmailTransport.sendReply({
        threadId: thread.externalThreadKey,
        recipientEmail: recipient,
        messageBody: replyBody,
      });
    } catch (err) {
      // Includes ComposioAuthError. Don't propagate — tools may have
      // already executed.
      const message = err instanceof Error ? err.message : String(err);
      log.error(
        { runId: run.id, err: message, errName: (err as { name?: string })?.name },
        "gmail send threw",
      );
      logOutboundConsole({
        tag: `${tag}/send_threw`,
        via: "gmail",
        run,
        replyMessageId,
        fromEmail,
        recipient,
        replySubject,
        inboundMessageId: inbound.messageId,
        references,
        iterations: args.iterations,
        toolCalls: args.toolCalls,
        replyBody,
      });
      return { status: "send_failed", reason: `send threw: ${message}` };
    }
    if (!result.ok) {
      log.warn(
        { runId: run.id, err: result.error },
        "gmail send returned !ok",
      );
      logOutboundConsole({
        tag: `${tag}/send_failed`,
        via: "gmail",
        run,
        replyMessageId,
        fromEmail,
        recipient,
        replySubject,
        inboundMessageId: inbound.messageId,
        references,
        iterations: args.iterations,
        toolCalls: args.toolCalls,
        replyBody,
      });
      return { status: "send_failed", reason: result.error };
    }
    log.info(
      { runId: run.id, gmailLogId: result.logId, data: result.data },
      "outbound reply sent via Gmail",
    );
  }

  logOutboundConsole({
    tag,
    via,
    run,
    replyMessageId,
    fromEmail,
    recipient,
    replySubject,
    inboundMessageId: inbound.messageId,
    references,
    iterations: args.iterations,
    toolCalls: args.toolCalls,
    replyBody,
  });
  return { status: "ok" };
}

interface OutboundConsoleArgs {
  tag: string;
  via: string;
  run: Run;
  replyMessageId: string;
  fromEmail: string;
  recipient: string;
  replySubject: string;
  inboundMessageId: string;
  references: string[];
  iterations: number;
  toolCalls: number;
  replyBody: string;
}

function logOutboundConsole(a: OutboundConsoleArgs): void {
  if (!process.stdout.isTTY) return;
  // eslint-disable-next-line no-console
  console.log(`\n=== OUTBOUND EMAIL [via=${a.via} tag=${a.tag}] ===`);
  console.log(`Run-ID: ${a.run.id}`);
  console.log(`Message-ID: ${a.replyMessageId}`);
  console.log(`From: ${a.fromEmail}`);
  console.log(`To:   ${a.recipient}`);
  console.log(`Subject: ${a.replySubject}`);
  console.log(`In-Reply-To: ${a.inboundMessageId}`);
  console.log(`References:  ${a.references.join(" ")}`);
  console.log(`Iterations: ${a.iterations}, tool calls: ${a.toolCalls}`);
  console.log("");
  console.log(a.replyBody);
  console.log("=============================================\n");
}

/** Distinguishes a Gmail thread_id (hex) from an RFC822 Message-ID (`<...>`). */
function isGmailThreadKey(key: string): boolean {
  return !!key && !key.startsWith("<");
}

/**
 * Extract the bare email from an RFC822-style "From" value.
 *
 *   `Anuja Limaye <anujalimaye2001@gmail.com>` → `anujalimaye2001@gmail.com`
 *   `<anujalimaye2001@gmail.com>`             → `anujalimaye2001@gmail.com`
 *   `anujalimaye2001@gmail.com`               → `anujalimaye2001@gmail.com`
 *
 * Always returns lowercased so the allowlist comparison is canonical and
 * we don't double-toLowerCase at every callsite. RFC 5321 technically
 * makes the local-part case-sensitive, but everyone treats addresses as
 * case-insensitive in practice.
 */
export function extractBareEmail(addr: string): string {
  const m = addr.match(/<([^>]+)>/);
  return (m?.[1] ?? addr).trim().toLowerCase();
}
