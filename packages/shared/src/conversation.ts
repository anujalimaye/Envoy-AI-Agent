import type Anthropic from "@anthropic-ai/sdk";
import type { Message } from "@envoy/db";

// Folds an ordered thread of stored Messages into the Anthropic message
// shape the agent loop expects. Inbound (from the human) becomes a `user`
// turn; outbound (from the agent) becomes an `assistant` turn. Empty
// bodies are skipped so the model isn't handed blank turns.
export function mapThreadToMessages(
  prior: Message[],
): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of prior) {
    const body = m.bodyText.trim();
    if (body.length === 0) continue;
    out.push({
      role: m.direction === "inbound" ? "user" : "assistant",
      content: body,
    });
  }
  return out;
}
