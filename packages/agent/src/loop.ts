import type Anthropic from "@anthropic-ai/sdk";

export type ToolExecutor = (call: {
  name: string;
  input: unknown;
}) => Promise<unknown> | unknown;

export type StepType = "assistant_text" | "tool_call" | "tool_result";

export interface RunStepEvent {
  idx: number;
  type: StepType;
  text?: string;
  toolUseId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
}

export interface RunLoopOptions {
  anthropic: Anthropic;
  model?: string;
  systemPrompt: string;
  tools: Anthropic.Tool[];
  toolExecutor: ToolExecutor;
  messages: Anthropic.MessageParam[];
  maxIterations?: number;
  maxToolCalls?: number;
  toolResultMaxChars?: number;
  timeoutMs?: number;
  maxTokens?: number;
  onStep?: (step: RunStepEvent) => Promise<void> | void;
}

export interface RunLoopResult {
  finalText: string;
  stopReason: string;
  iterations: number;
  toolCallCount: number;
  hitIterationCap: boolean;
  hitToolCallCap: boolean;
}

const DEFAULT_MODEL = "claude-sonnet-4-5";
const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_MAX_TOOL_CALLS = 25;
const DEFAULT_TOOL_RESULT_MAX_CHARS = 8_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_TOKENS = 4096;

export async function runAgentLoop(
  opts: RunLoopOptions,
): Promise<RunLoopResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`agent run timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([runLoopInternal(opts), timeoutPromise]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function runLoopInternal(opts: RunLoopOptions): Promise<RunLoopResult> {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxToolCalls = opts.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const toolResultMaxChars =
    opts.toolResultMaxChars ?? DEFAULT_TOOL_RESULT_MAX_CHARS;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;

  // Work on a copy — never mutate caller's array.
  const messages: Anthropic.MessageParam[] = [...opts.messages];

  let stepIdx = 0;
  let toolCallCount = 0;
  let iterations = 0;
  let stopReason = "";
  let lastTextChunks: string[] = [];
  let hitToolCallCap = false;

  const emit = async (step: Omit<RunStepEvent, "idx">): Promise<void> => {
    const event: RunStepEvent = { idx: stepIdx, ...step };
    stepIdx += 1;
    if (opts.onStep) await opts.onStep(event);
  };

  for (let i = 0; i < maxIterations; i++) {
    iterations = i + 1;

    const response = await opts.anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      system: opts.systemPrompt,
      messages,
      tools: opts.tools,
    });
    stopReason = response.stop_reason ?? "";

    lastTextChunks = [];
    for (const block of response.content) {
      if (block.type === "text") {
        lastTextChunks.push(block.text);
        await emit({ type: "assistant_text", text: block.text });
      }
    }

    if (response.stop_reason !== "tool_use") {
      return {
        finalText: lastTextChunks.join("\n").trim(),
        stopReason,
        iterations,
        toolCallCount,
        hitIterationCap: false,
        hitToolCallCap: false,
      };
    }

    // Keep tool_use IDs paired by pushing the assistant turn verbatim.
    messages.push({ role: "assistant", content: response.content });

    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;

      if (toolCallCount >= maxToolCalls) {
        hitToolCallCap = true;
        break;
      }
      toolCallCount += 1;

      await emit({
        type: "tool_call",
        toolUseId: block.id,
        toolName: block.name,
        toolInput: block.input,
      });

      let output: unknown;
      try {
        output = await opts.toolExecutor({
          name: block.name,
          input: block.input,
        });
      } catch (err) {
        // Fatal errors (auth/integration not connected) must surface to the
        // caller so it can mark the run failed and prompt a reconnect.
        // Name check avoids a runtime dep from loop.ts on composio.ts.
        if (err instanceof Error && err.name === "ComposioAuthError") {
          throw err;
        }
        output = {
          error: err instanceof Error ? err.message : String(err),
        };
      }

      await emit({
        type: "tool_result",
        toolUseId: block.id,
        toolName: block.name,
        toolOutput: output,
      });

      const json = JSON.stringify(output ?? null);
      const content =
        json.length > toolResultMaxChars
          ? `${json.slice(0, toolResultMaxChars)}…[truncated]`
          : json;

      toolResults.push({
        type: "tool_result",
        tool_use_id: block.id,
        content,
      });
    }

    if (hitToolCallCap) {
      return {
        finalText:
          lastTextChunks.join("\n").trim() ||
          "I hit the tool-call limit before finishing.",
        stopReason,
        iterations,
        toolCallCount,
        hitIterationCap: false,
        hitToolCallCap: true,
      };
    }

    messages.push({ role: "user", content: toolResults });
  }

  return {
    finalText:
      lastTextChunks.join("\n").trim() ||
      "I couldn't finish within the iteration limit.",
    stopReason,
    iterations,
    toolCallCount,
    hitIterationCap: true,
    hitToolCallCap: false,
  };
}
