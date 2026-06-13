/**
 * Envoy CLI — exercises the same agent loop that powers the webhook.
 *
 * Defaults to real Composio Google Calendar tools. Set USE_MOCK_TOOLS=true
 * in .env (or the shell) for offline runs with the M0 mocks.
 *
 *   pnpm agent "what's on my calendar this week?"
 *   pnpm agent "schedule a 30 min coffee with josh@databricks.com next Tuesday afternoon"
 *   USE_MOCK_TOOLS=true pnpm agent "list my events"
 */
import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";
import {
  buildSystemPrompt,
  CALENDAR_TOOL_SLUGS,
  ComposioAuthError,
  createComposioProvider,
  mockCalendarTools,
  mockToolExecutor,
  runAgentLoop,
  type ComposioToolProvider,
} from "./index.js";

const cliArgs = process.argv.slice(2).join(" ");
const task =
  cliArgs ||
  "Set up a 30 minute coffee with josh@databricks.com next Tuesday afternoon.";

const useMocks = process.env.USE_MOCK_TOOLS === "true";

const provider: ComposioToolProvider = useMocks
  ? { tools: mockCalendarTools, executor: mockToolExecutor }
  : await createComposioProvider({
      apiKey: requireEnv("COMPOSIO_API_KEY"),
      userId: requireEnv("COMPOSIO_USER_ID"),
      toolSlugs: CALENDAR_TOOL_SLUGS,
    });

const systemPrompt = buildSystemPrompt({
  agent: {
    name: "Envoy",
    role: "Chief of Staff",
    instructions: `- timezone: Europe/Berlin
- preferred meeting length: 30 minutes
- usual meeting hours: 10:00-17:00`,
  },
  user: { name: "Alex Weber", email: "alex@example.com" },
  now: new Date(),
  timezone: process.env.DEFAULT_TIMEZONE ?? "Europe/Berlin",
});

console.log(`\n=== USER REQUEST (${useMocks ? "MOCK" : "REAL"} tools) ===\n${task}\n`);

const result = await runAgentLoop({
  anthropic: new Anthropic(),
  systemPrompt,
  tools: provider.tools,
  toolExecutor: provider.executor,
  messages: [{ role: "user", content: task }],
  onStep: (step) => {
    if (step.type === "assistant_text") {
      console.log(`--- step ${step.idx} (assistant) ---\n${step.text ?? ""}\n`);
    } else if (step.type === "tool_call") {
      console.log(`[tool call] ${step.toolName}(${JSON.stringify(step.toolInput)})`);
    } else if (step.type === "tool_result") {
      console.log(`[tool result] ${truncate(JSON.stringify(step.toolOutput), 400)}\n`);
    }
  },
}).catch((err) => {
  if (err instanceof ComposioAuthError) {
    console.error(`\n!!! Composio auth error on ${err.toolName}: ${err.message}`);
    console.error("    Reconnect Google Calendar in the Composio dashboard.\n");
  } else {
    console.error("Agent error:", err);
  }
  process.exit(1);
});

if (result.hitIterationCap) {
  console.log(`=== STOPPED: hit max iterations (${result.iterations}) ===\n`);
} else if (result.hitToolCallCap) {
  console.log(`=== STOPPED: hit max tool calls (${result.toolCallCount}) ===\n`);
} else {
  console.log(`=== DONE (stop_reason: ${result.stopReason}) ===\n`);
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    console.error("Set it in .env, or run with USE_MOCK_TOOLS=true to use the mocks.");
    process.exit(1);
  }
  return v;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
