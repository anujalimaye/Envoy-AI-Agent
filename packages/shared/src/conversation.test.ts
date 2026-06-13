import type { Message } from "@envoy/db";
import { describe, expect, it } from "vitest";
import { mapThreadToMessages } from "./conversation.js";

function msg(overrides: Partial<Message>): Message {
  return {
    id: overrides.id ?? "00000000-0000-0000-0000-000000000000",
    threadId: overrides.threadId ?? "thread",
    messageId: overrides.messageId ?? "<x@y>",
    direction: overrides.direction ?? "inbound",
    fromEmail: overrides.fromEmail ?? "a@b.c",
    toEmail: overrides.toEmail ?? "c@d.e",
    bodyText: overrides.bodyText ?? "",
    headers: overrides.headers ?? {},
    createdAt: overrides.createdAt ?? new Date(),
  };
}

describe("mapThreadToMessages", () => {
  it("maps inbound→user and outbound→assistant in order", () => {
    const result = mapThreadToMessages([
      msg({ direction: "inbound", bodyText: "hi there" }),
      msg({ direction: "outbound", bodyText: "hello, how can I help?" }),
      msg({ direction: "inbound", bodyText: "book me a meeting" }),
    ]);

    expect(result).toEqual([
      { role: "user", content: "hi there" },
      { role: "assistant", content: "hello, how can I help?" },
      { role: "user", content: "book me a meeting" },
    ]);
  });

  it("skips messages with empty or whitespace-only bodies", () => {
    const result = mapThreadToMessages([
      msg({ direction: "inbound", bodyText: "real content" }),
      msg({ direction: "outbound", bodyText: "   " }),
      msg({ direction: "inbound", bodyText: "" }),
    ]);

    expect(result).toEqual([{ role: "user", content: "real content" }]);
  });

  it("returns [] for an empty thread", () => {
    expect(mapThreadToMessages([])).toEqual([]);
  });
});
