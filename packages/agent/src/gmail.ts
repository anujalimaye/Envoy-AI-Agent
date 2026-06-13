/**
 * Gmail transport via Composio.
 *
 * Deliberately separate from `composio.ts`. `composio.ts` builds the
 * model-facing tool surface (`ComposioToolProvider`) — Google Calendar
 * actions the agent chooses during reasoning. This file is OUR code
 * calling Composio's Gmail send action directly as transport. The
 * agent never sees `GMAIL_*` in its tool list; "transport vs agent
 * decision — keep them separate" (PLAN §1).
 *
 * The action we use is `GMAIL_REPLY_TO_THREAD`, which requires a Gmail
 * `thread_id` and reuses the original subject. `GMAIL_SEND_EMAIL`
 * (which has NO thread_id parameter) is unused in M1b.
 */
import { Composio } from "@composio/core";
import { ComposioAuthError, type ComposioLikeSdk } from "./composio.js";

/**
 * Gmail toolkit version pin. Composio v3 rejects "latest" at execute
 * time. Read the current version from the Composio dashboard
 * (Toolkits → Gmail → Version) and either update this constant or
 * override via the `GMAIL_TOOLKIT_VERSION` env var.
 *
 * Empty string means "rely on the env override at runtime"; set a
 * real value here once you've confirmed it in the dashboard.
 */
export const GMAIL_TOOLKIT_VERSION = "";

export interface SendReplyArgs {
  /** Gmail thread_id from `messages.headers.gmail.threadId` / `threads.external_thread_key`. */
  threadId: string;
  /** Where the reply goes — the human we're replying to. */
  recipientEmail: string;
  /** Plain-text reply body. */
  messageBody: string;
  cc?: string[];
  bcc?: string[];
}

export type SendReplyResult =
  | { ok: true; data: Record<string, unknown>; logId?: string }
  | { ok: false; error: string };

export interface GmailTransport {
  sendReply(args: SendReplyArgs): Promise<SendReplyResult>;
}

export interface CreateGmailTransportOpts {
  apiKey: string;
  userId: string;
  /** Defaults to `GMAIL_TOOLKIT_VERSION`. Required if the constant is empty. */
  toolkitVersion?: string;
  /** Test seam. Production callers leave undefined. */
  _sdk?: ComposioLikeSdk;
}

export function createGmailTransport(
  opts: CreateGmailTransportOpts,
): GmailTransport {
  const version = opts.toolkitVersion ?? GMAIL_TOOLKIT_VERSION;
  if (!opts._sdk && !version) {
    throw new Error(
      "createGmailTransport: GMAIL_TOOLKIT_VERSION is empty and no toolkitVersion " +
        "was passed. Set GMAIL_TOOLKIT_VERSION in env (or update the constant) — " +
        "Composio v3 rejects 'latest' at execute time.",
    );
  }

  const sdk: ComposioLikeSdk =
    opts._sdk ??
    (new Composio({
      apiKey: opts.apiKey,
      toolkitVersions: { gmail: version },
    }) as unknown as ComposioLikeSdk);

  return {
    async sendReply(args) {
      const sendArgs: Record<string, unknown> = {
        thread_id: args.threadId,
        recipient_email: args.recipientEmail,
        message_body: args.messageBody,
        is_html: false,
      };
      if (args.cc && args.cc.length > 0) sendArgs.cc = args.cc;
      if (args.bcc && args.bcc.length > 0) sendArgs.bcc = args.bcc;

      let response;
      try {
        response = await sdk.tools.execute("GMAIL_REPLY_TO_THREAD", {
          userId: opts.userId,
          arguments: sendArgs,
        });
      } catch (err) {
        if (isAuthError(err)) {
          throw new ComposioAuthError(
            "GMAIL_REPLY_TO_THREAD",
            errorMessage(err),
          );
        }
        return { ok: false, error: errorMessage(err) };
      }

      if (response.successful === false) {
        const msg = response.error ?? "tool execution failed";
        if (isAuthErrorMessage(msg)) {
          throw new ComposioAuthError("GMAIL_REPLY_TO_THREAD", msg);
        }
        return { ok: false, error: msg };
      }
      return { ok: true, data: response.data, logId: response.logId };
    },
  };
}

/**
 * Test/dev transport: succeeds without calling Composio. Used by the
 * worker when `USE_MOCK_TOOLS=true` so offline development still
 * produces a complete outbound row + audit trail.
 */
export function mockGmailTransport(): GmailTransport {
  return {
    async sendReply(_args) {
      return { ok: true, data: { mocked: true }, logId: undefined };
    },
  };
}

// Local copy of composio.ts's auth-detection helpers. Duplicated
// deliberately so `gmail.ts` doesn't pull on private internals of the
// calendar adapter — the cost is ~15 lines, the benefit is that each
// adapter stays self-contained and the calendar file remains
// untouched in M1b.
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
  /\b40[13]\b/,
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
