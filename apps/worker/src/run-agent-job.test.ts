import type Anthropic from "@anthropic-ai/sdk";
import {
  ComposioAuthError,
  type ComposioToolProvider,
  type GmailTransport,
  type SendReplyArgs,
  type SendReplyResult,
} from "@envoy/agent";
import { runSteps, type Agent, type Database, type Message, type Run, type Thread, type User } from "@envoy/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { extractBareEmail, runAgentJob, type RunAgentJobDeps } from "./run-agent-job.js";

/**
 * The fake DB. We only mock the four drizzle call shapes that
 * run-agent-job actually uses, returning canned data per row id.
 *
 * - update(runs).set(...).where(...).returning()  → returns [run] or [] (CAS)
 * - query.{agents,users,messages}.findFirst       → returns canned row
 * - query.messages.findMany                       → returns canned rows
 * - insert(runSteps).values(...)                  → captured into stepsInserted
 * - insert(messages).values(...)                  → captured into outboundInserted
 *
 * Note: drizzle's where()/eq() arguments are passed through as opaque
 * objects; our fakes don't inspect them — they just hand back what the
 * test set up. The CAS check (only return a row when status='queued') is
 * controlled by `casReturns` per call.
 */
interface FakeState {
  runRow: Run;
  agentRow: Agent;
  userRow: User;
  inboundRow: Message;
  threadRow: Thread;
  recentOutboundCount: number;  // value returned by db.query.messages.findMany for the 5-min rate-limit lookup
  priorMessages: Message[];
  // Sequence of return values for db.update(runs)...returning() calls.
  // First call is the CAS; later calls are status updates and return [].
  casReturns: Run[][];
  stepsInserted: unknown[];
  outboundInserted: unknown[];
  updateCalls: unknown[];
}

function makeFakeDb(state: FakeState): Database {
  let updateCallIdx = 0;
  const db = {
    update(_table: unknown) {
      const callIdx = updateCallIdx;
      updateCallIdx += 1;
      return {
        set(values: unknown) {
          state.updateCalls.push({ callIdx, values });
          return {
            where(_predicate: unknown) {
              return {
                returning: async () => state.casReturns[callIdx] ?? [],
              };
            },
          };
        },
      };
    },
    insert(table: unknown) {
      return {
        values: async (values: unknown) => {
          if (table === (runSteps as unknown)) {
            state.stepsInserted.push(values);
          } else {
            state.outboundInserted.push(values);
          }
        },
      };
    },
    query: {
      agents: { findFirst: async () => state.agentRow },
      users: { findFirst: async () => state.userRow },
      messages: {
        findFirst: async () => state.inboundRow,
        // First call (in runAgentJob's context load) returns priorMessages;
        // second call (the rate-limit lookup in persistOutboundReply)
        // returns N rows shaped as "recent outbound" so the .length check fires.
        findMany: vi
          .fn()
          .mockImplementationOnce(async () => state.priorMessages)
          .mockImplementationOnce(async () =>
            Array.from({ length: state.recentOutboundCount }, (_, i) => ({
              ...state.inboundRow,
              id: `recent-${i}`,
              direction: "outbound" as const,
            })),
          ),
      },
      threads: {
        findFirst: async () => state.threadRow,
      },
    },
  };
  return db as unknown as Database;
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    agentId: "agent-1",
    threadId: "thread-1",
    trigger: "email",
    status: "running",
    input: "What's on my calendar this week?",
    output: null,
    error: null,
    startedAt: new Date("2026-06-09T10:00:00Z"),
    finishedAt: null,
    createdAt: new Date("2026-06-09T10:00:00Z"),
    ...overrides,
  };
}

function makeAgent(): Agent {
  return {
    id: "agent-1",
    userId: "user-1",
    name: "Envoy",
    slug: "envoy",
    role: "Chief of Staff",
    instructions: "- be brief",
    allowedTools: [],
    isActive: true,
    createdAt: new Date("2026-06-01T00:00:00Z"),
  };
}

function makeUser(): User {
  return {
    id: "user-1",
    email: "owner@example.com",
    name: "Owner",
    plan: "free",
    createdAt: new Date("2026-06-01T00:00:00Z"),
  };
}

function makeThread(externalThreadKey: string = "<inbound-1@example.com>"): Thread {
  return {
    id: "thread-1",
    agentId: "agent-1",
    externalThreadKey,
    subject: "calendar",
    createdAt: new Date("2026-06-09T09:59:00Z"),
  };
}

function makeInbound(): Message {
  return {
    id: "msg-in-1",
    threadId: "thread-1",
    messageId: "<inbound-1@example.com>",
    direction: "inbound",
    fromEmail: "sender@example.com",
    toEmail: "envoy@agents.localhost",
    bodyText: "What's on my calendar this week?",
    headers: {
      subject: "calendar",
      references: ["<inbound-0@example.com>"],
      inReplyTo: null,
    },
    createdAt: new Date("2026-06-09T09:59:00Z"),
  };
}

function makeMockAnthropic(opts: {
  text?: string;
  throwsBeforeFinal?: Error;
}): Anthropic {
  const create = vi.fn(async () => {
    if (opts.throwsBeforeFinal) throw opts.throwsBeforeFinal;
    return {
      id: "msg_abc",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "text", text: opts.text ?? "Done." }],
    };
  });
  return { messages: { create } } as unknown as Anthropic;
}

function makeToolProvider(executor?: ComposioToolProvider["executor"]): ComposioToolProvider {
  return {
    tools: [],
    executor:
      executor ??
      (() => {
        throw new Error("tool executor should not be called in this test");
      }),
  };
}

function makeGmailTransport(
  sendReply?: (args: SendReplyArgs) => Promise<SendReplyResult>,
): GmailTransport & { sendReply: ReturnType<typeof vi.fn> } {
  const mock = vi
    .fn<(args: SendReplyArgs) => Promise<SendReplyResult>>()
    .mockImplementation(
      sendReply ??
        (async () => ({ ok: true, data: { mocked: true }, logId: undefined })),
    );
  return { sendReply: mock };
}

function makeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: () => makeLog(),
  } as unknown as RunAgentJobDeps["log"];
}

function makeDeps(overrides: Partial<RunAgentJobDeps> = {}): RunAgentJobDeps {
  return {
    db: overrides.db!,
    anthropic: overrides.anthropic ?? makeMockAnthropic({}),
    toolProvider: overrides.toolProvider ?? makeToolProvider(),
    gmailTransport: overrides.gmailTransport ?? makeGmailTransport(),
    env: overrides.env ?? {
      AGENT_EMAIL_DOMAIN: "agents.localhost",
      DEFAULT_TIMEZONE: "Europe/Berlin",
      ENVOY_GMAIL_ADDRESS: "envoy.assistant.demo@gmail.com",
      REPLY_TO_ALLOWLIST: null,
      USE_MOCK_TOOLS: false,
    },
    log: overrides.log ?? makeLog(),
  };
}

function makeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    runRow: makeRun(),
    agentRow: makeAgent(),
    userRow: makeUser(),
    inboundRow: makeInbound(),
    threadRow: makeThread(),
    recentOutboundCount: 0,
    priorMessages: [],
    casReturns: [[makeRun()]], // CAS succeeds by default
    stepsInserted: [],
    outboundInserted: [],
    updateCalls: [],
    ...overrides,
  };
}

describe("runAgentJob", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("happy path: CAS succeeds, loop runs, run marked succeeded, outbound written", async () => {
    const state = makeState();
    const db = makeFakeDb(state);
    const anthropic = makeMockAnthropic({ text: "Here is your schedule." });

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, anthropic }),
    );

    expect(result).toEqual({
      status: "succeeded",
      runId: "run-1",
      iterations: 1,
      toolCalls: 0,
    });
    // CAS set queued→running, then a second update set status='succeeded'.
    expect(state.updateCalls.length).toBe(2);
    expect((state.updateCalls[0] as { values: { status: string } }).values.status).toBe(
      "running",
    );
    expect((state.updateCalls[1] as { values: { status: string } }).values.status).toBe(
      "succeeded",
    );
    expect((state.updateCalls[1] as { values: { output: string } }).values.output).toBe(
      "Here is your schedule.",
    );
    // One assistant_text step written.
    expect(state.stepsInserted).toHaveLength(1);
    // One outbound message written.
    expect(state.outboundInserted).toHaveLength(1);
    const outbound = state.outboundInserted[0] as {
      direction: string;
      bodyText: string;
      fromEmail: string;
      toEmail: string;
      headers: { inReplyTo: string; references: string[]; subject: string };
    };
    expect(outbound.direction).toBe("outbound");
    expect(outbound.bodyText).toBe("Here is your schedule.");
    expect(outbound.fromEmail).toBe("envoy@agents.localhost");
    expect(outbound.toEmail).toBe("sender@example.com");
    expect(outbound.headers.inReplyTo).toBe("<inbound-1@example.com>");
    expect(outbound.headers.references).toEqual([
      "<inbound-0@example.com>",
      "<inbound-1@example.com>",
    ]);
    expect(outbound.headers.subject).toBe("Re: calendar");
  });

  it("idempotency: CAS returns [] → skipped, no steps, no outbound, no further updates", async () => {
    const state = makeState({ casReturns: [[]] }); // CAS finds no queued row
    const db = makeFakeDb(state);
    const log = makeLog();

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, log }),
    );

    expect(result).toEqual({ status: "skipped", runId: "run-1", reason: "not_queued" });
    expect(state.stepsInserted).toHaveLength(0);
    expect(state.outboundInserted).toHaveLength(0);
    // Only the CAS attempt; no follow-up updates.
    expect(state.updateCalls).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1" }),
      expect.stringContaining("not in 'queued' state"),
    );
  });

  it("ComposioAuthError surfaced inside the loop → run='failed', outbound auth-error reply, returns auth_error", async () => {
    const state = makeState();
    const db = makeFakeDb(state);
    const tools = [
      {
        name: "GOOGLECALENDAR_EVENTS_LIST",
        description: "list",
        input_schema: { type: "object" as const, properties: {} },
      },
    ];
    const toolProvider: ComposioToolProvider = {
      tools,
      executor: () => {
        throw new ComposioAuthError(
          "GOOGLECALENDAR_EVENTS_LIST",
          "connected account not found",
        );
      },
    };

    // Anthropic asks for the tool, then would return text, but the executor throws first.
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          id: "msg_abc",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "GOOGLECALENDAR_EVENTS_LIST",
              input: {},
            },
          ],
        })),
      },
    } as unknown as Anthropic;

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, anthropic, toolProvider }),
    );

    expect(result).toEqual({ status: "auth_error", runId: "run-1" });
    // updates: CAS, then failed-with-auth-message.
    expect(state.updateCalls).toHaveLength(2);
    const failed = state.updateCalls[1] as {
      values: { status: string; error: string; output: string };
    };
    expect(failed.values.status).toBe("failed");
    expect(failed.values.error).toMatch(/composio auth/);
    expect(failed.values.output).toMatch(/Google Calendar isn't connected/);
    // Outbound auth-error reply written.
    expect(state.outboundInserted).toHaveLength(1);
    const outbound = state.outboundInserted[0] as { bodyText: string };
    expect(outbound.bodyText).toMatch(/Google Calendar isn't connected/);
  });

  it("unknown error mid-loop → run='failed' with the raw error and rethrows", async () => {
    const state = makeState();
    const db = makeFakeDb(state);
    const anthropic = makeMockAnthropic({
      throwsBeforeFinal: new Error("anthropic 503"),
    });

    await expect(
      runAgentJob(
        { runId: "run-1", inboundMessageId: "msg-in-1" },
        makeDeps({ db, anthropic }),
      ),
    ).rejects.toThrow(/anthropic 503/);
    // CAS, then failed update.
    expect(state.updateCalls).toHaveLength(2);
    const failed = state.updateCalls[1] as {
      values: { status: string; error: string };
    };
    expect(failed.values.status).toBe("failed");
    expect(failed.values.error).toBe("anthropic 503");
    // No outbound reply on unknown errors (the BullMQ retry will or
    // won't fire; either way, no half-baked reply gets sent).
    expect(state.outboundInserted).toHaveLength(0);
  });

  it("prior thread messages are folded into the Anthropic context", async () => {
    const state = makeState({
      priorMessages: [
        {
          ...makeInbound(),
          id: "msg-prior-1",
          messageId: "<inbound-0@example.com>",
          direction: "inbound",
          bodyText: "Earlier question",
          createdAt: new Date("2026-06-09T09:00:00Z"),
        },
        {
          ...makeInbound(),
          id: "msg-prior-2",
          messageId: "<outbound-0@example.com>",
          direction: "outbound",
          bodyText: "Earlier answer",
          fromEmail: "envoy@agents.localhost",
          toEmail: "sender@example.com",
          createdAt: new Date("2026-06-09T09:30:00Z"),
        },
      ],
    });
    const db = makeFakeDb(state);
    const anthropic = makeMockAnthropic({ text: "ok" });

    await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, anthropic }),
    );

    const create = (anthropic.messages.create as unknown) as ReturnType<typeof vi.fn>;
    expect(create).toHaveBeenCalledTimes(1);
    const args = create.mock.calls[0]?.[0] as {
      messages: { role: string; content: string }[];
    };
    expect(args.messages).toEqual([
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" },
    ]);
  });

  // -- M1b: Gmail outbound dispatch --------------------------------------

  it("Gmail-origin thread → gmailTransport.sendReply called with correct args", async () => {
    const state = makeState({ threadRow: makeThread("1955abc") });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, gmailTransport }),
    );

    expect(gmailTransport.sendReply).toHaveBeenCalledTimes(1);
    expect(gmailTransport.sendReply).toHaveBeenCalledWith({
      threadId: "1955abc",
      recipientEmail: "sender@example.com",
      messageBody: "Done.",
    });
    // outbound row persisted with gmail.sentVia
    expect(state.outboundInserted).toHaveLength(1);
    const outbound = state.outboundInserted[0] as { headers: { gmail: { sentVia: string } } };
    expect(outbound.headers.gmail.sentVia).toBe("GMAIL_REPLY_TO_THREAD");
  });

  it("HTTP-origin thread (RFC822 key) → sendReply NOT called; console path; outbound row still inserted", async () => {
    const state = makeState({ threadRow: makeThread("<rfc@host>") });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, gmailTransport }),
    );

    expect(gmailTransport.sendReply).not.toHaveBeenCalled();
    expect(state.outboundInserted).toHaveLength(1);
  });

  it("USE_MOCK_TOOLS=true → mock transport called, outbound persisted with audit headers", async () => {
    const state = makeState({ threadRow: makeThread("1955abc") });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({
        db,
        gmailTransport,
        env: {
          AGENT_EMAIL_DOMAIN: "agents.localhost",
          DEFAULT_TIMEZONE: "Europe/Berlin",
          ENVOY_GMAIL_ADDRESS: "envoy.assistant.demo@gmail.com",
          REPLY_TO_ALLOWLIST: null,
          USE_MOCK_TOOLS: true,
        },
      }),
    );

    // With USE_MOCK_TOOLS=true, the Gmail path is skipped entirely.
    expect(gmailTransport.sendReply).not.toHaveBeenCalled();
    // But the outbound row still carries the Gmail audit headers.
    const outbound = state.outboundInserted[0] as { headers: { gmail: { sentVia: string } } };
    expect(outbound.headers.gmail.sentVia).toBe("GMAIL_REPLY_TO_THREAD");
  });

  it("allowlist rejects recipient → run failed, sendReply NOT called, no throw", async () => {
    const state = makeState({ threadRow: makeThread("1955abc") });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({
        db,
        gmailTransport,
        env: {
          AGENT_EMAIL_DOMAIN: "agents.localhost",
          DEFAULT_TIMEZONE: "Europe/Berlin",
          ENVOY_GMAIL_ADDRESS: "envoy.assistant.demo@gmail.com",
          REPLY_TO_ALLOWLIST: ["only-this-one@example.com"],
          USE_MOCK_TOOLS: false,
        },
      }),
    );

    expect(result.status).toBe("send_failed");
    expect(gmailTransport.sendReply).not.toHaveBeenCalled();
    // updates: CAS, then 'succeeded', then downgrade to 'failed' (3 total).
    expect(state.updateCalls).toHaveLength(3);
    const failed = state.updateCalls[2] as {
      values: { status: string; error: string };
    };
    expect(failed.values.status).toBe("failed");
    expect(failed.values.error).toMatch(/allowlist/);
    const outbound = state.outboundInserted[0] as {
      headers: { gmail: { sendFailed: string | boolean } };
    };
    expect(outbound.headers.gmail.sendFailed).toMatch(/allowlist/);
  });

  it("recipient in `Name <addr>` form passes the allowlist when addr is listed, and the send uses the bare addr", async () => {
    const state = makeState({
      threadRow: makeThread("1955abc"),
      inboundRow: {
        ...makeInbound(),
        fromEmail: "Anuja Limaye <anujalimaye2001@gmail.com>",
      },
    });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({
        db,
        gmailTransport,
        env: {
          AGENT_EMAIL_DOMAIN: "agents.localhost",
          DEFAULT_TIMEZONE: "Europe/Berlin",
          ENVOY_GMAIL_ADDRESS: "envoy.assistant.demo@gmail.com",
          REPLY_TO_ALLOWLIST: ["anujalimaye2001@gmail.com"],
          USE_MOCK_TOOLS: false,
        },
      }),
    );

    expect(result.status).toBe("succeeded");
    expect(gmailTransport.sendReply).toHaveBeenCalledTimes(1);
    expect(gmailTransport.sendReply).toHaveBeenCalledWith({
      threadId: "1955abc",
      recipientEmail: "anujalimaye2001@gmail.com",
      messageBody: "Done.",
    });
    // Outbound row stores the bare email (consistent with what Composio sees).
    const outbound = state.outboundInserted[0] as { toEmail: string };
    expect(outbound.toEmail).toBe("anujalimaye2001@gmail.com");
  });

  it("per-thread rate limit (>=3 recent outbound) → run failed, sendReply NOT called, no throw", async () => {
    const state = makeState({
      threadRow: makeThread("1955abc"),
      recentOutboundCount: 3,
    });
    const db = makeFakeDb(state);
    const gmailTransport = makeGmailTransport();

    const result = await runAgentJob(
      { runId: "run-1", inboundMessageId: "msg-in-1" },
      makeDeps({ db, gmailTransport }),
    );

    expect(result.status).toBe("send_failed");
    expect(gmailTransport.sendReply).not.toHaveBeenCalled();
    const failed = state.updateCalls[2] as {
      values: { status: string; error: string };
    };
    expect(failed.values.status).toBe("failed");
    expect(failed.values.error).toMatch(/rate limit/);
    const outbound = state.outboundInserted[0] as {
      headers: { gmail: { sendFailed: string | boolean } };
    };
    expect(outbound.headers.gmail.sendFailed).toMatch(/rate limit/);
  });
});

describe("extractBareEmail", () => {
  it("strips `Name <addr>` to `addr` (lowercased)", () => {
    expect(extractBareEmail("Anuja Limaye <anujalimaye2001@gmail.com>")).toBe(
      "anujalimaye2001@gmail.com",
    );
  });

  it("strips bracketed-only `<addr>`", () => {
    expect(extractBareEmail("<x@y.com>")).toBe("x@y.com");
  });

  it("passes a bare address through (lowercased + trimmed)", () => {
    expect(extractBareEmail("  Foo@BAR.com  ")).toBe("foo@bar.com");
  });
});
