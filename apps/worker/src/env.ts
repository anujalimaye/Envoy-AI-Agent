import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  ANTHROPIC_API_KEY: z.string().min(1),
  COMPOSIO_API_KEY: z.string().min(1),
  COMPOSIO_USER_ID: z.string().min(1),
  AGENT_EMAIL_DOMAIN: z.string().min(1).default("agents.localhost"),
  DEFAULT_TIMEZONE: z.string().min(1).default("UTC"),
  USE_MOCK_TOOLS: z
    .union([z.literal("true"), z.literal("false")])
    .default("false")
    .transform((v) => v === "true"),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // M1b — Gmail transport.
  ENVOY_GMAIL_ADDRESS: z.string().email(),
  // Optional safety: comma-separated allowlist. If unset, no
  // restriction. If set (recommended in dev), the worker refuses to
  // send Gmail replies to addresses not on the list.
  REPLY_TO_ALLOWLIST: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim().length > 0
        ? v.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0)
        : null,
    ),
  // Composio v3 rejects "latest" at execute time. Read the current
  // value from the dashboard. Optional here because the constant in
  // packages/agent/src/gmail.ts is also empty by default — exactly one
  // of them must be set in M1b.
  GMAIL_TOOLKIT_VERSION: z.string().optional(),
});

export const env = envSchema.parse(process.env);
export type Env = z.infer<typeof envSchema>;
