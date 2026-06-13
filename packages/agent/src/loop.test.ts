import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { runAgentLoop, type RunStepEvent } from "./loop.js";

type FakeResponse = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
  >;
  stop_reason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";
};

function fakeAnthropic(responses: FakeResponse[]): Anthropic {
  const queue = [...responses];
  return {
    messages: {
      create: async () => {
        const next = queue.shift();
        if (!next) throw new Error("fakeAnthropic: ran out of scripted responses");
        return next;
      },
    },
  } as unknown as Anthropic;
}

const stubTool: Anthropic.Tool = {
  name: "Stub",
  description: "no-op",
  input_schema: { type: "object", properties: {} },
};

describe("runAgentLoop", () => {
  it("returns concatenated text on end_turn after one iteration", async () => {
    const steps: RunStepEvent[] = [];
    const result = await runAgentLoop({
      anthropic: fakeAnthropic([
        {
          stop_reason: "end_turn",
          content: [
            { type: "text", text: "Hello." },
            { type: "text", text: "Done." },
          ],
        },
      ]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => ({ ok: true }),
      messages: [{ role: "user", content: "hi" }],
      onStep: (s) => {
        steps.push(s);
      },
    });

    expect(result.finalText).toBe("Hello.\nDone.");
    expect(result.iterations).toBe(1);
    expect(result.toolCallCount).toBe(0);
    expect(result.hitIterationCap).toBe(false);
    expect(result.hitToolCallCap).toBe(false);
    expect(steps.map((s) => s.type)).toEqual(["assistant_text", "assistant_text"]);
    expect(steps[0]?.idx).toBe(0);
    expect(steps[1]?.idx).toBe(1);
  });

  it("threads tool_use → tool_result → final text", async () => {
    const steps: RunStepEvent[] = [];
    const executor = vi.fn().mockResolvedValue({ time: "13:00" });

    const result = await runAgentLoop({
      anthropic: fakeAnthropic([
        {
          stop_reason: "tool_use",
          content: [
            { type: "text", text: "Looking it up." },
            { type: "tool_use", id: "tu_1", name: "GetTime", input: { tz: "UTC" } },
          ],
        },
        {
          stop_reason: "end_turn",
          content: [{ type: "text", text: "It is 13:00." }],
        },
      ]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: executor,
      messages: [{ role: "user", content: "what time is it?" }],
      onStep: (s) => {
        steps.push(s);
      },
    });

    expect(executor).toHaveBeenCalledWith({ name: "GetTime", input: { tz: "UTC" } });
    expect(result.finalText).toBe("It is 13:00.");
    expect(result.iterations).toBe(2);
    expect(result.toolCallCount).toBe(1);

    expect(steps.map((s) => s.type)).toEqual([
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
    expect(steps.map((s) => s.idx)).toEqual([0, 1, 2, 3]);
    expect(steps[1]?.toolUseId).toBe("tu_1");
    expect(steps[2]?.toolUseId).toBe("tu_1");
    expect(steps[2]?.toolOutput).toEqual({ time: "13:00" });
  });

  it("stops at maxIterations when the model keeps requesting tools", async () => {
    const toolUseResponse: FakeResponse = {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu", name: "Stub", input: {} }],
    };

    const result = await runAgentLoop({
      anthropic: fakeAnthropic([toolUseResponse, toolUseResponse]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => ({}),
      messages: [{ role: "user", content: "go" }],
      maxIterations: 2,
    });

    expect(result.hitIterationCap).toBe(true);
    expect(result.iterations).toBe(2);
    expect(result.finalText).toMatch(/iteration limit/i);
  });

  it("surfaces the last model text when iteration cap is hit", async () => {
    const result = await runAgentLoop({
      anthropic: fakeAnthropic([
        {
          stop_reason: "tool_use",
          content: [
            { type: "text", text: "midway thoughts" },
            { type: "tool_use", id: "tu", name: "Stub", input: {} },
          ],
        },
      ]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => ({}),
      messages: [{ role: "user", content: "go" }],
      maxIterations: 1,
    });

    expect(result.hitIterationCap).toBe(true);
    expect(result.finalText).toBe("midway thoughts");
  });

  it("stops at maxToolCalls cap with hitToolCallCap=true", async () => {
    const result = await runAgentLoop({
      anthropic: fakeAnthropic([
        {
          stop_reason: "tool_use",
          content: [
            { type: "tool_use", id: "tu_a", name: "Stub", input: {} },
            { type: "tool_use", id: "tu_b", name: "Stub", input: {} },
          ],
        },
      ]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => ({}),
      messages: [{ role: "user", content: "go" }],
      maxToolCalls: 1,
    });

    expect(result.hitToolCallCap).toBe(true);
    expect(result.toolCallCount).toBe(1);
  });

  it("captures toolExecutor errors as {error} without throwing", async () => {
    const steps: RunStepEvent[] = [];
    const result = await runAgentLoop({
      anthropic: fakeAnthropic([
        {
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu", name: "Stub", input: {} }],
        },
        {
          stop_reason: "end_turn",
          content: [{ type: "text", text: "handled" }],
        },
      ]),
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => {
        throw new Error("boom");
      },
      messages: [{ role: "user", content: "go" }],
      onStep: (s) => {
        steps.push(s);
      },
    });

    expect(result.finalText).toBe("handled");
    const toolResult = steps.find((s) => s.type === "tool_result");
    expect(toolResult?.toolOutput).toEqual({ error: "boom" });
  });

  it("awaits onStep before proceeding (rejection propagates)", async () => {
    await expect(
      runAgentLoop({
        anthropic: fakeAnthropic([
          {
            stop_reason: "end_turn",
            content: [{ type: "text", text: "ok" }],
          },
        ]),
        systemPrompt: "sys",
        tools: [stubTool],
        toolExecutor: () => ({}),
        messages: [{ role: "user", content: "go" }],
        onStep: async () => {
          throw new Error("persistence failed");
        },
      }),
    ).rejects.toThrow("persistence failed");
  });

  it("truncates oversized tool results before re-feeding", async () => {
    const captured: Anthropic.MessageCreateParams[] = [];
    const fake = {
      messages: {
        create: async (params: Anthropic.MessageCreateParams) => {
          captured.push(params);
          if (captured.length === 1) {
            return {
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "tu", name: "Stub", input: {} }],
            };
          }
          return {
            stop_reason: "end_turn",
            content: [{ type: "text", text: "done" }],
          };
        },
      },
    } as unknown as Anthropic;

    const big = "x".repeat(20_000);
    await runAgentLoop({
      anthropic: fake,
      systemPrompt: "sys",
      tools: [stubTool],
      toolExecutor: () => ({ big }),
      messages: [{ role: "user", content: "go" }],
      toolResultMaxChars: 100,
    });

    // The second call's last message is a user turn carrying the tool result;
    // its content string should be truncated to ~100 chars + suffix.
    const second = captured[1];
    expect(second).toBeDefined();
    const lastMsg = second?.messages[second.messages.length - 1];
    const block = Array.isArray(lastMsg?.content) ? lastMsg?.content[0] : undefined;
    const content = block && typeof block === "object" && "content" in block ? block.content : "";
    expect(typeof content).toBe("string");
    expect((content as string).length).toBeLessThan(200);
    expect(content).toMatch(/truncated/);
  });
});
