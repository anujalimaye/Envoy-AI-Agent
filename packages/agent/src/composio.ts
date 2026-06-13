import type Anthropic from "@anthropic-ai/sdk";
import { Composio } from "@composio/core";
import type { ToolExecutor } from "./loop.js";

/**
 * Google Calendar tool slugs exposed to the model (M3).
 *
 * Picked deliberately small (vs Composio's full 48-tool surface) to keep the
 * model focused. Direct analogues of the M0/M2 mocks plus UPDATE for
 * follow-up edits ("move it to 4pm"). If Composio renames a slug, the SDK
 * surfaces a clean "tool not found" error rather than silent garbage.
 */
export const CALENDAR_TOOL_SLUGS = [
  "GOOGLECALENDAR_FIND_FREE_SLOTS",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GOOGLECALENDAR_CREATE_EVENT",
  "GOOGLECALENDAR_UPDATE_EVENT",
  "GOOGLECALENDAR_DELETE_EVENT",
] as const;

/**
 * Pinned Google Calendar toolkit version. Composio v3 requires a concrete
 * version for manual tool execution — calling with "latest" throws
 * ComposioToolVersionRequiredError. Update this constant when bumping.
 * The current value matches the version shown in the Composio dashboard.
 */
export const GOOGLECALENDAR_TOOLKIT_VERSION = "20260429_00";

export interface ComposioToolProvider {
  tools: Anthropic.Tool[];
  executor: ToolExecutor;
}

export interface CreateComposioProviderOpts {
  apiKey: string;
  userId: string;
  toolSlugs: readonly string[];
  /**
   * Pinned toolkit versions, e.g. `{ googlecalendar: "20260429_00" }`.
   * Required by Composio v3 for manual tool execution. Defaults to the
   * Google Calendar version pinned in this file.
   */
  toolkitVersions?: Record<string, string>;
  /**
   * Test-only seam. Inject a stub SDK to avoid hitting the real Composio API
   * in unit tests. Production callers leave this undefined.
   */
  _sdk?: ComposioLikeSdk;
}

/** Minimal slice of @composio/core that this adapter uses. */
export interface ComposioLikeSdk {
  tools: {
    getRawComposioTools(query: {
      tools?: string[];
      toolkits?: string[];
    }): Promise<ReadonlyArray<RawComposioTool>>;
    execute(
      slug: string,
      body: { userId: string; arguments: Record<string, unknown> },
    ): Promise<ToolExecuteResponseLike>;
  };
}

export interface RawComposioTool {
  slug: string;
  name: string;
  description?: string;
  inputParameters?: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolExecuteResponseLike {
  data: Record<string, unknown>;
  error: string | null;
  successful: boolean;
  logId?: string;
}

/** Thrown when Composio reports the connected account is missing/revoked. */
export class ComposioAuthError extends Error {
  constructor(
    public readonly toolName: string,
    message: string,
  ) {
    super(message);
    this.name = "ComposioAuthError";
  }
}

export async function createComposioProvider(
  opts: CreateComposioProviderOpts,
): Promise<ComposioToolProvider> {
  const toolkitVersions = opts.toolkitVersions ?? {
    googlecalendar: GOOGLECALENDAR_TOOLKIT_VERSION,
  };
  const sdk: ComposioLikeSdk =
    opts._sdk ??
    (new Composio({
      apiKey: opts.apiKey,
      toolkitVersions,
    }) as unknown as ComposioLikeSdk);

  const slugList = [...opts.toolSlugs];

  const raw = await sdk.tools.getRawComposioTools({ tools: slugList });

  // Preserve the requested slug order in the output so prompt-level ordering
  // is deterministic across runs.
  const bySlug = new Map(raw.map((t) => [t.slug, t]));
  const tools: Anthropic.Tool[] = [];
  for (const slug of slugList) {
    const t = bySlug.get(slug);
    if (t) tools.push(toAnthropicTool(t));
  }

  const knownSlugs = new Set(tools.map((t) => t.name));

  const executor: ToolExecutor = async ({ name, input }) => {
    if (!knownSlugs.has(name)) {
      return { error: `Unknown tool: ${name}` };
    }

    let response: ToolExecuteResponseLike;
    try {
      response = await sdk.tools.execute(name, {
        userId: opts.userId,
        arguments: (input as Record<string, unknown>) ?? {},
      });
    } catch (err) {
      if (isAuthError(err)) {
        throw new ComposioAuthError(name, errorMessage(err));
      }
      throw err;
    }

    if (response.successful === false) {
      const msg = response.error ?? "tool execution failed";
      if (isAuthErrorMessage(msg)) {
        throw new ComposioAuthError(name, msg);
      }
      return { error: msg };
    }
    return response.data;
  };

  return { tools, executor };
}

function toAnthropicTool(t: RawComposioTool): Anthropic.Tool {
  const params = t.inputParameters;
  const inputSchema: Anthropic.Tool["input_schema"] = {
    type: "object",
    properties: (params?.properties ?? {}) as Record<string, unknown>,
  };
  if (params?.required && params.required.length > 0) {
    (inputSchema as { required?: string[] }).required = params.required;
  }
  return {
    name: t.slug,
    description: t.description ?? t.name,
    input_schema: inputSchema,
  };
}

/**
 * Auth-failure detection. Composio v3 exposes a class hierarchy under
 * ComposioError but the concrete classes are not part of the package's
 * stable public API, so we match on `name` and message patterns. The
 * patterns are intentionally lenient — false positives only convert a
 * cryptic error into a clearer one.
 */
const AUTH_ERROR_NAMES = new Set([
  "ComposioConnectedAccountNotFoundError",
  "ComposioMultipleConnectedAccountsError",
  "ComposioSharedConnectionNotAccessibleError",
]);

const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /connected\s+account/i,
  /no(t)?\s+connected/i,
  /unauthori[sz]ed/i,
  /\bauth(entication)?\b.*(fail|expir|invalid|revoke|missing)/i,
  /\b40[13]\b/, // 401 / 403
];

function isAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  if (name && AUTH_ERROR_NAMES.has(name)) return true;
  return isAuthErrorMessage(errorMessage(err));
}

function isAuthErrorMessage(msg: string): boolean {
  return AUTH_ERROR_PATTERNS.some((p) => p.test(msg));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
