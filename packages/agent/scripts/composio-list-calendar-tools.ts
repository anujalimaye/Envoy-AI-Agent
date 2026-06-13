/**
 * One-shot script (delete after use): lists every Google Calendar tool that
 * Composio exposes for the configured user, so we can pin the canonical slug
 * names in CALENDAR_TOOL_SLUGS. Per PLAN §2.
 *
 *   pnpm tsx --env-file=.env scripts/composio-list-calendar-tools.ts
 */
import { Composio } from "@composio/core";

const apiKey = process.env.COMPOSIO_API_KEY;
const userId = process.env.COMPOSIO_USER_ID;
if (!apiKey || !userId) {
  console.error("COMPOSIO_API_KEY and COMPOSIO_USER_ID must be set in .env");
  process.exit(1);
}

const composio = new Composio({ apiKey });
const tools = await composio.tools.getRawComposioTools({
  toolkits: ["googlecalendar"],
  limit: 100,
});

console.log(`Composio returned ${tools.length} Google Calendar tools:\n`);
for (const t of tools) {
  console.log(`  ${t.slug}`);
  if (t.description) console.log(`    — ${t.description.split("\n")[0]?.slice(0, 100)}`);
}
