import { type Agent, type Database, type Thread } from "@envoy/db";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isGmailThreadKey,
  registerGmailWebhook,
  synthesizeMessageId,
} from "./webhooks-gmail.js";

interface FakeState {
  agent: Agent | undefined;
  threadByKey: Map<string, Thread>;
  insertedThreads: { agentId: string; externalThreadKey: string; subject: string }[];
  insertedMessages: Record<string, unknown>[];
  insertedRuns: Record<string, unknown>[];
  // Set when the next insert(messages) should throw a unique-violation.
  messagesUniqueViolation: boolean;
}

function makeAgent(): Agent {
  return {
    id: "agent-1",
    userId: "user-1",
    name: "Envoy",
    slug: "envoy",
    role: "Chief of Staff",
    instructions: "",
    allowedTools: [],
    isActive: true,
    createdAt: new Date("2026-06-01T00:00:00Z"),
  };
}

function makeThread(externalThreadKey: string): Thread {
  return {
    id: `thread-${externalThreadKey}`,
    agentId: "agent-1",
    externalThreadKey,
    subject: "anything",
    createdAt: new Date(),
  };
}

function makeFakeDb(state: FakeState): Database {
  const db = {
    insert(table: { _: { name?: string } } | unknown) {
      const name = (table as { _?: { name?: string } })._?.name;
      return {
        // `.values()` is SYNC in drizzle — returns a chainable that
        // exposes `.returning()` (which IS async). The worker tests
        // use a shorter chain (`await .values()`); this route needs
        // the full `.values().returning()` form.
        values(values: Record<string, unknown>) {
          return {
            returning: async () => {
              if (name === "threads") {
                state.insertedThreads.push(values as { agentId: string; externalThreadKey: string; subject: string });
                const row = makeThread(
                  (values as { externalThreadKey: string }).externalThreadKey,
                );
                return [row];
              }
              if (name === "messages") {
                if (state.messagesUniqueViolation) {
                  state.messagesUniqueViolation = false;
                  const e = new Error(
                    "duplicate key value violates unique constraint \"messages_message_id_unique\"",
                  );
                  (e as unknown as { code: string }).code = "23505";
                  throw e;
                }
                state.insertedMessages.push(values);
                return [{ id: `msg-${state.insertedMessages.length}` }];
              }
              if (name === "runs") {
                state.insertedRuns.push(values);
                return [{ id: `run-${state.insertedRuns.length}` }];
              }
              return [];
            },
          };
        },
      };
    },
    query: {
      agents: {
        findFirst: async () => state.agent,
      },
      threads: {
        findFirst: async ({ where }: { where: { __key?: string } }) => {
          // We can't introspect the drizzle expression, so the fake
          // just falls back to using whatever was last set up — see
          // setupThreadLookup() below which monkey-patches this.
          void where;
          return undefined;
        },
      },
    },
  };
  return db as unknown as Database;
}

// Drizzle's table objects have a Symbol-named `_` metadata field. Our
// fake reads `_.name`. The real schema modules set that via pgTable.
// Since we don't actually import them in this test, we monkey-patch
// the table objects with a stub before calling registerGmailWebhook —
// done via vi.doMock below.
vi.mock("@envoy/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@envoy/db")>();
  return {
    ...actual,
    // Stub each table object with a `_` field the fake can read.
    agents: Object.assign({}, actual.agents, { _: { name: "agents" } }),
    threads: Object.assign({}, actual.threads, { _: { name: "threads" } }),
    messages: Object.assign({}, actual.messages, { _: { name: "messages" } }),
    runs: Object.assign({}, actual.runs, { _: { name: "runs" } }),
  };
});

interface FakeQueue {
  add: ReturnType<typeof vi.fn>;
}

function makeQueue(): FakeQueue {
  return { add: vi.fn().mockResolvedValue({ id: "job-1" }) };
}

interface FakeComposio {
  triggers: {
    verifyWebhook: ReturnType<typeof vi.fn>;
  };
}

function makeComposio(
  innerPayload: Record<string, unknown>,
  opts: { throwName?: string } = {},
): FakeComposio {
  return {
    triggers: {
      verifyWebhook: vi.fn(async () => {
        if (opts.throwName) {
          const err = Object.assign(new Error("bad"), { name: opts.throwName });
          throw err;
        }
        return {
          version: "V3" as const,
          payload: {
            id: "ev-1",
            uuid: "uuid-1",
            triggerSlug: "GMAIL_NEW_GMAIL_MESSAGE",
            toolkitSlug: "gmail",
            userId: "user",
            payload: innerPayload,
            metadata: {
              id: "ev-1",
              uuid: "uuid-1",
              toolkitSlug: "gmail",
              triggerSlug: "GMAIL_NEW_GMAIL_MESSAGE",
              triggerConfig: {},
              connectedAccount: {
                id: "ca",
                uuid: "u",
                authConfigId: "ac",
                authConfigUUID: "u",
                userId: "user",
                status: "ACTIVE" as const,
              },
            },
          },
          rawPayload: innerPayload,
        };
      }),
    },
  };
}

function postBody(): Record<string, unknown> {
  return { fake: "envelope" }; // body content is irrelevant; verifyWebhook is mocked
}

const envCfg = {
  COMPOSIO_WEBHOOK_SECRET: "secret",
  ENVOY_GMAIL_ADDRESS: "envoy.assistant.demo@gmail.com",
  ENVOY_AGENT_SLUG: "envoy",
};

const headers = {
  "content-type": "application/json",
  "webhook-id": "msg_1",
  "webhook-signature": "v1,deadbeef",
  "webhook-timestamp": "1717000000",
};

function setupApp(state: FakeState, inner: Record<string, unknown>, opts: { throwName?: string } = {}) {
  const app = Fastify({ logger: false });
  const queue = makeQueue();
  const composio = makeComposio(inner, opts);
  const db = makeFakeDb(state);
  return registerGmailWebhook(app, {
    db,
    queue: queue as unknown as Parameters<typeof registerGmailWebhook>[1]["queue"],
    composio: composio as unknown as Parameters<typeof registerGmailWebhook>[1]["composio"],
    env: envCfg,
  }).then(() => ({ app, queue, composio }));
}

function makeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    agent: makeAgent(),
    threadByKey: new Map(),
    insertedThreads: [],
    insertedMessages: [],
    insertedRuns: [],
    messagesUniqueViolation: false,
    ...overrides,
  };
}

describe("POST /webhooks/gmail", () => {
  beforeEach(() => vi.clearAllMocks());

  it("happy path: verifies, persists, enqueues with synthesized messageId", async () => {
    const state = makeState();
    const innerPayload = {
      id: "1955abc",
      subject: "hello",
      message_text: "what is on my calendar?",
      sender: "alice@example.com",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "thread-xyz",
    };
    const { app, queue, composio } = await setupApp(state, innerPayload);

    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ status: "queued", runId: expect.any(String) });
    expect(composio.triggers.verifyWebhook).toHaveBeenCalledTimes(1);
    expect(state.insertedThreads).toHaveLength(1);
    expect(state.insertedThreads[0]).toMatchObject({
      agentId: "agent-1",
      externalThreadKey: "thread-xyz",
    });
    expect(state.insertedMessages).toHaveLength(1);
    expect(state.insertedMessages[0]).toMatchObject({
      direction: "inbound",
      fromEmail: "alice@example.com",
      toEmail: "envoy.assistant.demo@gmail.com",
      messageId: "<gmail-1955abc@mail.gmail.com>",
    });
    expect(state.insertedRuns).toHaveLength(1);
    expect(queue.add).toHaveBeenCalledWith(
      "agent-run",
      expect.objectContaining({ runId: expect.any(String) }),
      { jobId: "<gmail-1955abc@mail.gmail.com>" },
    );
  });

  it("invalid signature → 401, no DB writes, no queue.add", async () => {
    const state = makeState();
    const { app, queue } = await setupApp(
      state,
      { id: "x", subject: "", message_text: "" },
      { throwName: "ComposioWebhookSignatureVerificationError" },
    );

    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });

    expect(res.statusCode).toBe(401);
    expect(state.insertedMessages).toHaveLength(0);
    expect(state.insertedRuns).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("payload verifier error → 400", async () => {
    const state = makeState();
    const { app } = await setupApp(
      state,
      { id: "x", subject: "", message_text: "" },
      { throwName: "ComposioWebhookPayloadError" },
    );
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(res.statusCode).toBe(400);
  });

  it("loop guard A: sender === envoy address → 200 ignored:self-send, no writes", async () => {
    const state = makeState();
    const inner = {
      id: "x",
      subject: "",
      message_text: "",
      sender: "envoy.assistant.demo@gmail.com",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "t",
    };
    const { app, queue } = await setupApp(state, inner);
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ignored: "self-send" });
    expect(state.insertedMessages).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("loop guard B: agent address not in to/cc/bcc → 200 ignored:not-addressed-to-agent", async () => {
    const state = makeState();
    const inner = {
      id: "x",
      subject: "",
      message_text: "",
      sender: "alice@example.com",
      to: "someone-else@example.com",
      thread_id: "t",
    };
    const { app, queue } = await setupApp(state, inner);
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ignored: "not-addressed-to-agent" });
    expect(state.insertedMessages).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("missing sender field → 400 fail-closed", async () => {
    const state = makeState();
    const inner = {
      id: "x",
      subject: "",
      message_text: "",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "t",
    };
    const { app } = await setupApp(state, inner);
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(res.statusCode).toBe(400);
  });

  it("unique-violation on second post with same Gmail id → 200 deduped:true", async () => {
    const state = makeState({ messagesUniqueViolation: true });
    const inner = {
      id: "1955abc",
      subject: "",
      message_text: "",
      sender: "alice@example.com",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "t",
    };
    const { app, queue } = await setupApp(state, inner);
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ deduped: true });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("uses payload.message_id verbatim when it looks like a real RFC822 ID", async () => {
    const state = makeState();
    const inner = {
      id: "1955abc",
      subject: "",
      message_text: "",
      sender: "alice@example.com",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "t",
      message_id: "<real-rfc822@example.com>",
    };
    const { app } = await setupApp(state, inner);
    await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(state.insertedMessages[0]).toMatchObject({
      messageId: "<real-rfc822@example.com>",
    });
  });

  it("synthesizes messageId when payload.message_id is absent", async () => {
    const state = makeState();
    const inner = {
      id: "1955abc",
      subject: "",
      message_text: "",
      sender: "alice@example.com",
      to: "envoy.assistant.demo@gmail.com",
      thread_id: "t",
    };
    const { app } = await setupApp(state, inner);
    await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers,
      payload: postBody(),
    });
    expect(state.insertedMessages[0]).toMatchObject({
      messageId: "<gmail-1955abc@mail.gmail.com>",
    });
  });

  it("misses required headers → 400", async () => {
    const state = makeState();
    const { app } = await setupApp(state, { id: "x", subject: "", message_text: "" });
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/gmail",
      headers: { "content-type": "application/json" }, // no webhook-* headers
      payload: postBody(),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("helpers", () => {
  it("isGmailThreadKey distinguishes Gmail vs RFC822 keys", () => {
    expect(isGmailThreadKey("1955abc")).toBe(true);
    expect(isGmailThreadKey("<rfc@example.com>")).toBe(false);
    expect(isGmailThreadKey("")).toBe(false);
  });

  it("synthesizeMessageId synthesizes when message_id is absent or malformed", () => {
    expect(synthesizeMessageId({ id: "abc" })).toBe(
      "<gmail-abc@mail.gmail.com>",
    );
    expect(synthesizeMessageId({ id: "abc", message_id: "not-rfc" })).toBe(
      "<gmail-abc@mail.gmail.com>",
    );
    expect(
      synthesizeMessageId({ id: "abc", message_id: "<real@host.com>" }),
    ).toBe("<real@host.com>");
  });
});
