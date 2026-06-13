import { Composio } from "@composio/core";
import { createDb } from "@envoy/db";
import {
  AGENT_RUN_QUEUE,
  defaultAgentRunJobOptions,
  type AgentRunJobData,
} from "@envoy/shared";
import { Queue } from "bullmq";
import Fastify from "fastify";
import IORedis from "ioredis";
import { env } from "./env.js";
import { registerEmailWebhook } from "./routes/webhooks-email.js";
import { registerGmailWebhook } from "./routes/webhooks-gmail.js";

const { db, sql } = createDb(env.DATABASE_URL);

const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue<AgentRunJobData>(AGENT_RUN_QUEUE, {
  connection,
  defaultJobOptions: defaultAgentRunJobOptions,
});

// M1b: Composio client used here ONLY for `triggers.verifyWebhook`.
// Tool execution happens in the worker process.
const composio = new Composio({ apiKey: env.COMPOSIO_API_KEY });

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});

app.get("/health", async () => ({ ok: true }));

await registerEmailWebhook(app, { db, queue });
await registerGmailWebhook(app, {
  db,
  queue,
  composio,
  env: {
    COMPOSIO_WEBHOOK_SECRET: env.COMPOSIO_WEBHOOK_SECRET,
    ENVOY_GMAIL_ADDRESS: env.ENVOY_GMAIL_ADDRESS,
    ENVOY_AGENT_SLUG: env.ENVOY_AGENT_SLUG,
  },
});

app.log.info(
  { queue: AGENT_RUN_QUEUE, gmail: env.ENVOY_GMAIL_ADDRESS, slug: env.ENVOY_AGENT_SLUG },
  "api ready (producer mode)",
);

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await queue.close();
  await connection.quit();
  await sql.end();
  process.exit(0);
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

try {
  await app.listen({ host: "0.0.0.0", port: env.API_PORT });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
