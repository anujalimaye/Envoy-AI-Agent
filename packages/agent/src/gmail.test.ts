import { describe, expect, it, vi } from "vitest";
import { ComposioAuthError, type ComposioLikeSdk } from "./composio.js";
import { createGmailTransport, mockGmailTransport } from "./gmail.js";

function fakeSdk(execute: ComposioLikeSdk["tools"]["execute"]): ComposioLikeSdk {
  return {
    tools: {
      getRawComposioTools: vi.fn().mockResolvedValue([]),
      execute,
    },
  };
}

describe("createGmailTransport", () => {
  it("sends a reply via GMAIL_REPLY_TO_THREAD with the exact arguments shape", async () => {
    const exec = vi
      .fn()
      .mockResolvedValue({ data: { id: "remote-1" }, error: null, successful: true });
    const t = createGmailTransport({
      apiKey: "k",
      userId: "user-42",
      toolkitVersion: "v1",
      _sdk: fakeSdk(exec),
    });

    const result = await t.sendReply({
      threadId: "1955abc",
      recipientEmail: "alice@example.com",
      messageBody: "thanks!",
    });

    expect(exec).toHaveBeenCalledWith("GMAIL_REPLY_TO_THREAD", {
      userId: "user-42",
      arguments: {
        thread_id: "1955abc",
        recipient_email: "alice@example.com",
        message_body: "thanks!",
        is_html: false,
      },
    });
    expect(result).toEqual({ ok: true, data: { id: "remote-1" }, logId: undefined });
  });

  it("returns { ok: false, error } on non-auth successful=false", async () => {
    const exec = vi.fn().mockResolvedValue({
      data: {},
      error: "Thread not found",
      successful: false,
    });
    const t = createGmailTransport({
      apiKey: "k",
      userId: "u",
      toolkitVersion: "v1",
      _sdk: fakeSdk(exec),
    });

    const result = await t.sendReply({
      threadId: "1955abc",
      recipientEmail: "alice@example.com",
      messageBody: "hi",
    });

    expect(result).toEqual({ ok: false, error: "Thread not found" });
  });

  it("throws ComposioAuthError when SDK throws an auth-shaped error", async () => {
    const authErr = Object.assign(new Error("connected account not found"), {
      name: "ComposioConnectedAccountNotFoundError",
    });
    const exec = vi.fn().mockRejectedValue(authErr);
    const t = createGmailTransport({
      apiKey: "k",
      userId: "u",
      toolkitVersion: "v1",
      _sdk: fakeSdk(exec),
    });

    await expect(
      t.sendReply({ threadId: "1955abc", recipientEmail: "alice@example.com", messageBody: "x" }),
    ).rejects.toBeInstanceOf(ComposioAuthError);
  });

  it("throws ComposioAuthError when successful=false but error message looks like auth", async () => {
    const exec = vi.fn().mockResolvedValue({
      data: {},
      error: "401 Unauthorized: no connected account",
      successful: false,
    });
    const t = createGmailTransport({
      apiKey: "k",
      userId: "u",
      toolkitVersion: "v1",
      _sdk: fakeSdk(exec),
    });
    await expect(
      t.sendReply({ threadId: "x", recipientEmail: "alice@example.com", messageBody: "y" }),
    ).rejects.toMatchObject({
      name: "ComposioAuthError",
      toolName: "GMAIL_REPLY_TO_THREAD",
    });
  });

  it("passes cc and bcc through; omits them when absent", async () => {
    const exec = vi.fn().mockResolvedValue({ data: {}, error: null, successful: true });
    const t = createGmailTransport({
      apiKey: "k",
      userId: "u",
      toolkitVersion: "v1",
      _sdk: fakeSdk(exec),
    });

    await t.sendReply({
      threadId: "tid",
      recipientEmail: "a@x.com",
      messageBody: "b",
      cc: ["c@x.com"],
      bcc: ["d@x.com"],
    });
    expect(exec).toHaveBeenLastCalledWith("GMAIL_REPLY_TO_THREAD", {
      userId: "u",
      arguments: {
        thread_id: "tid",
        recipient_email: "a@x.com",
        message_body: "b",
        is_html: false,
        cc: ["c@x.com"],
        bcc: ["d@x.com"],
      },
    });

    await t.sendReply({
      threadId: "tid",
      recipientEmail: "a@x.com",
      messageBody: "b",
      // cc/bcc undefined
    });
    const lastCall = exec.mock.calls[exec.mock.calls.length - 1];
    const args = (lastCall?.[1] as { arguments: Record<string, unknown> }).arguments;
    expect(args).not.toHaveProperty("cc");
    expect(args).not.toHaveProperty("bcc");
  });
});

describe("mockGmailTransport", () => {
  it("returns ok with mocked: true", async () => {
    const t = mockGmailTransport();
    const result = await t.sendReply({
      threadId: "any",
      recipientEmail: "any@x.com",
      messageBody: "x",
    });
    expect(result).toEqual({ ok: true, data: { mocked: true }, logId: undefined });
  });
});
