import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  API_PORT: z.coerce.number().int().positive().default(3000),
  AGENT_EMAIL_DOMAIN: z.string().min(1).default("agents.localhost"),
  // M1b — Gmail transport via Composio.
  // COMPOSIO_API_KEY is needed for `composio.triggers.verifyWebhook(...)`.
  // The API does NOT execute tools; the worker still owns that.
  COMPOSIO_API_KEY: z.string().min(1),
  COMPOSIO_WEBHOOK_SECRET: z.string().min(1),
  ENVOY_GMAIL_ADDRESS: z.string().email(),
  // The agent that Gmail-origin inbounds route to. M4 will replace this
  // with a per-connected-account mapping in the DB.
  ENVOY_AGENT_SLUG: z.string().min(1).default("envoy"),
});

export const env = envSchema.parse(process.env);
export type Env = z.infer<typeof envSchema>;
