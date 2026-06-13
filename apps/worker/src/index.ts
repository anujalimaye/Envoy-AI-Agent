/**
 * Envoy agent-run worker (M3.5 / M1b).
 *
 * Consumes BullMQ jobs from the "agent-run" queue, runs the Claude
 * tool-use loop, and sends outbound replies via Composio's Gmail
 * `GMAIL_REPLY_TO_THREAD` action (M1b) when the thread is Gmail-origin,
 * or `console.log`s the outbound (M3.5) for HTTP-origin threads and
 * `USE_MOCK_TOOLS=true`.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  CALENDAR_TOOL_SLUGS,
  createComposioProvider,
  createGmailTransport,
  mockCalendarTools,
  mockGmailTransport,
  mockToolExecutor,
  type ComposioToolProvider,
  type GmailTransport,
} from "@envoy/agent";
import { createDb } from "@envoy/db";
import { AGENT_RUN_QUEUE, type AgentRunJobData } from "@envoy/shared";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import pino from "pino";
import { env } from "./env.js";
import { runAgentJob } from "./run-agent-job.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

const { db, sql } = createDb(env.DATABASE_URL);
const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

const toolProvider: ComposioToolProvider = env.USE_MOCK_TOOLS
  ? { tools: mockCalendarTools, executor: mockToolExecutor }
  : await createComposioProvider({
      apiKey: env.COMPOSIO_API_KEY,
      userId: env.COMPOSIO_USER_ID,
      toolSlugs: CALENDAR_TOOL_SLUGS,
    });

const gmailTransport: GmailTransport = env.USE_MOCK_TOOLS
  ? mockGmailTransport()
  : createGmailTransport({
      apiKey: env.COMPOSIO_API_KEY,
      userId: env.COMPOSIO_USER_ID,
      toolkitVersion: env.GMAIL_TOOLKIT_VERSION,
    });

// BullMQ requires maxRetriesPerRequest = null on the consumer connection
// so it can manage reconnects itself.
const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

const worker = new Worker<AgentRunJobData>(
  AGENT_RUN_QUEUE,
  async (job) =>
    runAgentJob(job.data, {
      db,
      anthropic,
      toolProvider,
      gmailTransport,
      env: {
        AGENT_EMAIL_DOMAIN: env.AGENT_EMAIL_DOMAIN,
        DEFAULT_TIMEZONE: env.DEFAULT_TIMEZONE,
        ENVOY_GMAIL_ADDRESS: env.ENVOY_GMAIL_ADDRESS,
        REPLY_TO_ALLOWLIST: env.REPLY_TO_ALLOWLIST,
        USE_MOCK_TOOLS: env.USE_MOCK_TOOLS,
      },
      log: log.child({ jobId: job.id, runId: job.data.runId }),
    }),
  {
    connection,
    concurrency: env.WORKER_CONCURRENCY,
  },
);

worker.on("ready", () => {
  log.info(
    {
      queue: AGENT_RUN_QUEUE,
      concurrency: env.WORKER_CONCURRENCY,
      useMockTools: env.USE_MOCK_TOOLS,
      toolCount: toolProvider.tools.length,
      tools: toolProvider.tools.map((t) => t.name),
      gmail: env.ENVOY_GMAIL_ADDRESS,
      replyToAllowlistCount: env.REPLY_TO_ALLOWLIST?.length ?? null,
    },
    "worker ready",
  );
});

worker.on("active", (job) => {
  log.info({ jobId: job.id, runId: job.data.runId }, "job active");
});

worker.on("completed", (job, returnValue) => {
  log.info({ jobId: job.id, returnValue }, "job completed");
});

worker.on("failed", (job, err) => {
  log.error(
    {
      jobId: job?.id,
      runId: job?.data?.runId,
      attemptsMade: job?.attemptsMade,
      err: err.message,
    },
    "job failed",
  );
});

worker.on("error", (err) => {
  log.error({ err: err.message }, "worker error");
});

const shutdown = async (signal: string) => {
  log.info({ signal }, "shutting down");
  try {
    await worker.close();
  } catch (err) {
    log.error({ err }, "error closing worker");
  }
  try {
    await connection.quit();
  } catch (err) {
    log.error({ err }, "error closing redis");
  }
  try {
    await sql.end();
  } catch (err) {
    log.error({ err }, "error closing pg");
  }
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
