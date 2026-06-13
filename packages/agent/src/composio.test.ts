import { describe, expect, it, vi } from "vitest";
import {
  CALENDAR_TOOL_SLUGS,
  ComposioAuthError,
  createComposioProvider,
  type ComposioLikeSdk,
  type RawComposioTool,
  type ToolExecuteResponseLike,
} from "./composio.js";

function rawTool(slug: string, overrides: Partial<RawComposioTool> = {}): RawComposioTool {
  return {
    slug,
    name: slug,
    description: `desc for ${slug}`,
    inputParameters: {
      type: "object",
      properties: { foo: { type: "string" } },
      required: ["foo"],
    },
    ...overrides,
  };
}

function ok(data: Record<string, unknown> = {}): ToolExecuteResponseLike {
  return { data, error: null, successful: true };
}

function fakeSdk(opts: {
  raw?: RawComposioTool[];
  execute?: ComposioLikeSdk["tools"]["execute"];
} = {}): ComposioLikeSdk {
  return {
    tools: {
      getRawComposioTools: vi.fn().mockResolvedValue(opts.raw ?? []),
      execute: opts.execute ?? vi.fn().mockResolvedValue(ok()),
    },
  };
}

describe("createComposioProvider", () => {
  it("returns tools in the requested slug order", async () => {
    const sdk = fakeSdk({
      raw: [
        rawTool("GOOGLECALENDAR_EVENTS_LIST"),
        rawTool("GOOGLECALENDAR_FIND_FREE_SLOTS"),
        rawTool("GOOGLECALENDAR_CREATE_EVENT"),
      ],
    });

    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: [
        "GOOGLECALENDAR_FIND_FREE_SLOTS",
        "GOOGLECALENDAR_EVENTS_LIST",
        "GOOGLECALENDAR_CREATE_EVENT",
      ],
      _sdk: sdk,
    });

    expect(provider.tools.map((t) => t.name)).toEqual([
      "GOOGLECALENDAR_FIND_FREE_SLOTS",
      "GOOGLECALENDAR_EVENTS_LIST",
      "GOOGLECALENDAR_CREATE_EVENT",
    ]);
  });

  it("normalizes Composio tool shape to Anthropic.Tool", async () => {
    const sdk = fakeSdk({
      raw: [
        rawTool("GOOGLECALENDAR_CREATE_EVENT", {
          description: "Create an event.",
          inputParameters: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        }),
      ],
    });

    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_CREATE_EVENT"],
      _sdk: sdk,
    });

    expect(provider.tools[0]).toEqual({
      name: "GOOGLECALENDAR_CREATE_EVENT",
      description: "Create an event.",
      input_schema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      },
    });
  });

  it("handles tools with no inputParameters by defaulting to empty schema", async () => {
    const sdk = fakeSdk({
      raw: [{ slug: "X", name: "X" }],
    });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["X"],
      _sdk: sdk,
    });
    expect(provider.tools[0]?.input_schema).toEqual({ type: "object", properties: {} });
  });

  it("executor passes userId + input verbatim to the SDK", async () => {
    const exec = vi.fn().mockResolvedValue(ok({ event_id: "evt_1" }));
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_CREATE_EVENT")], execute: exec });

    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "user-42",
      toolSlugs: ["GOOGLECALENDAR_CREATE_EVENT"],
      _sdk: sdk,
    });

    const out = await provider.executor({
      name: "GOOGLECALENDAR_CREATE_EVENT",
      input: { title: "hi", duration: 30 },
    });

    expect(exec).toHaveBeenCalledWith("GOOGLECALENDAR_CREATE_EVENT", {
      userId: "user-42",
      arguments: { title: "hi", duration: 30 },
    });
    expect(out).toEqual({ event_id: "evt_1" });
  });

  it("returns {error} when the model invokes an unknown tool", async () => {
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_EVENTS_LIST")] });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_EVENTS_LIST"],
      _sdk: sdk,
    });
    const out = await provider.executor({ name: "NOT_A_REAL_TOOL", input: {} });
    expect(out).toEqual({ error: "Unknown tool: NOT_A_REAL_TOOL" });
  });

  it("returns {error} for non-auth business failures (successful=false)", async () => {
    const exec = vi.fn().mockResolvedValue({
      data: {},
      error: "Event already exists",
      successful: false,
    } satisfies ToolExecuteResponseLike);
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_CREATE_EVENT")], execute: exec });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_CREATE_EVENT"],
      _sdk: sdk,
    });
    const out = await provider.executor({ name: "GOOGLECALENDAR_CREATE_EVENT", input: {} });
    expect(out).toEqual({ error: "Event already exists" });
  });

  it("throws ComposioAuthError when the SDK raises a connected-account error class", async () => {
    const authErr = Object.assign(new Error("connected account not found"), {
      name: "ComposioConnectedAccountNotFoundError",
    });
    const exec = vi.fn().mockRejectedValue(authErr);
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_EVENTS_LIST")], execute: exec });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_EVENTS_LIST"],
      _sdk: sdk,
    });
    await expect(
      provider.executor({ name: "GOOGLECALENDAR_EVENTS_LIST", input: {} }),
    ).rejects.toBeInstanceOf(ComposioAuthError);
  });

  it("throws ComposioAuthError when successful=false but error message looks like auth", async () => {
    const exec = vi.fn().mockResolvedValue({
      data: {},
      error: "401 Unauthorized: no connected account",
      successful: false,
    } satisfies ToolExecuteResponseLike);
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_EVENTS_LIST")], execute: exec });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_EVENTS_LIST"],
      _sdk: sdk,
    });
    await expect(
      provider.executor({ name: "GOOGLECALENDAR_EVENTS_LIST", input: {} }),
    ).rejects.toMatchObject({ name: "ComposioAuthError", toolName: "GOOGLECALENDAR_EVENTS_LIST" });
  });

  it("does not wrap unrelated thrown errors", async () => {
    const exec = vi.fn().mockRejectedValue(new Error("network blip"));
    const sdk = fakeSdk({ raw: [rawTool("GOOGLECALENDAR_EVENTS_LIST")], execute: exec });
    const provider = await createComposioProvider({
      apiKey: "k",
      userId: "u",
      toolSlugs: ["GOOGLECALENDAR_EVENTS_LIST"],
      _sdk: sdk,
    });
    const settled = await Promise.resolve(
      provider.executor({ name: "GOOGLECALENDAR_EVENTS_LIST", input: {} }),
    ).then(
      () => ({ kind: "ok" as const }),
      (e: unknown) => ({ kind: "err" as const, err: e }),
    );
    expect(settled.kind).toBe("err");
    if (settled.kind === "err") {
      expect(settled.err).toBeInstanceOf(Error);
      expect(settled.err).not.toBeInstanceOf(ComposioAuthError);
      expect((settled.err as Error).message).toBe("network blip");
    }
  });

  it("CALENDAR_TOOL_SLUGS contains the five planned tools", () => {
    expect(CALENDAR_TOOL_SLUGS).toEqual([
      "GOOGLECALENDAR_FIND_FREE_SLOTS",
      "GOOGLECALENDAR_EVENTS_LIST",
      "GOOGLECALENDAR_CREATE_EVENT",
      "GOOGLECALENDAR_UPDATE_EVENT",
      "GOOGLECALENDAR_DELETE_EVENT",
    ]);
  });
});
