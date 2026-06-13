/**
 * One-shot script: register the Composio `GMAIL_NEW_GMAIL_MESSAGE`
 * trigger for our connected Gmail account (M1b).
 *
 * Why this exists: in Composio v3 the trigger instance is created via
 * the SDK (`composio.triggers.create`). The webhook DESTINATION URL is
 * configured separately at the PROJECT level — Composio routes ALL
 * "trigger"-type webhooks for that project to that one URL, regardless
 * of which toolkit/trigger they came from. The trigger-instance create
 * call has no `webhook_url` parameter.
 *
 *   POST /api/v3/org/project/webhook/update   body: { type: "trigger", webhook_url }
 *   GET  /api/v3/org/project/webhook?type=trigger   → { webhookUrl, webhookSecret, ... }
 *
 * Usage:
 *   pnpm tsx --env-file=../../.env scripts/register-gmail-trigger.ts \
 *     https://classroom-lung-anymore-guitars.trycloudflare.com/webhooks/gmail
 *
 * Re-running is safe (the SDK call is an upsert; the REST URL update
 * is idempotent). The cloudflared URL is taken as an ARG so it never
 * lands in git history.
 */
import { Composio } from "@composio/core";

const apiKey = process.env.COMPOSIO_API_KEY;
const userId = process.env.COMPOSIO_USER_ID;
if (!apiKey || !userId) {
  console.error("COMPOSIO_API_KEY and COMPOSIO_USER_ID must be set in .env");
  process.exit(1);
}

const CONNECTED_ACCOUNT_ID = "ca_3lB73L1XmhcZ"; // Gmail, envoy.assistant.demo@gmail.com
const AUTH_CONFIG_ID = "ac_muIQNpZxYkOX"; // for log only
const TRIGGER_SLUG = "GMAIL_NEW_GMAIL_MESSAGE";

const webhookUrl = process.argv[2]?.trim();
if (webhookUrl && !webhookUrl.startsWith("https://")) {
  console.error(`webhook URL must be https://. Got: ${webhookUrl}`);
  process.exit(1);
}
if (webhookUrl && !webhookUrl.endsWith("/webhooks/gmail")) {
  console.warn(
    `note: URL doesn't end in /webhooks/gmail — that's the path apps/api routes. Continuing anyway.`,
  );
}

const composio = new Composio({ apiKey });

// 1. Print the trigger type's config schema so we can see what
//    `triggerConfig` accepts (intervals, label filters, etc.).
console.log(`\n=== Step 1: trigger type schema (${TRIGGER_SLUG}) ===`);
const triggerType = await composio.triggers.getType(TRIGGER_SLUG);
console.log(`name:    ${triggerType.name}`);
console.log(`toolkit: ${triggerType.toolkit.slug}`);
if (triggerType.version) console.log(`version: ${triggerType.version}`);
console.log(`\nconfig schema (use this to fill triggerConfig):`);
console.log(JSON.stringify(triggerType.config, null, 2));
console.log(`\npayload schema (fields the webhook will deliver):`);
console.log(JSON.stringify(triggerType.payload, null, 2));

// 2. If a webhook URL was passed, set it at the project level via
//    the REST API. The @composio/core SDK does NOT expose this
//    setting — the underlying ComposioClient does, but it's
//    protected. So we hit the REST endpoint directly.
if (webhookUrl) {
  console.log(`\n=== Step 2: update project trigger-webhook URL ===`);
  try {
    const updateRes = await fetch(
      "https://backend.composio.dev/api/v3/org/project/webhook/update",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify({ type: "trigger", webhook_url: webhookUrl }),
      },
    );
    if (updateRes.ok) {
      console.log(`set trigger webhook URL → ${webhookUrl}`);
    } else {
      const body = await updateRes.text().catch(() => "");
      console.warn(
        `⚠️  webhook URL update returned ${updateRes.status} ${updateRes.statusText} — ` +
          `assuming the URL is set manually in the dashboard; continuing.`,
      );
      if (body) console.warn(`   response body: ${body.slice(0, 300)}`);
    }
  } catch (err) {
    console.warn(
      `⚠️  webhook URL update threw (${err instanceof Error ? err.message : String(err)}) — ` +
        `assuming the URL is set manually in the dashboard; continuing.`,
    );
  }
}

// 3. Create (upsert) the trigger instance for our connected Gmail.
//    For Gmail "new message", the config schema is what dictates
//    required fields — we mirror them here based on what `getType`
//    just printed. If it has no required fields, an empty object is
//    fine; otherwise we fill conservative defaults.
console.log(`\n=== Step 3: create trigger instance ===`);
const triggerConfig = buildTriggerConfig(triggerType.config);
console.log(`triggerConfig: ${JSON.stringify(triggerConfig)}`);
console.log(`userId:        ${userId}`);
console.log(`connectedAccountId: ${CONNECTED_ACCOUNT_ID} (auth ${AUTH_CONFIG_ID})`);

const created = await composio.triggers.create(userId, TRIGGER_SLUG, {
  connectedAccountId: CONNECTED_ACCOUNT_ID,
  triggerConfig,
});
console.log(`\n✅ triggerId: ${created.triggerId}`);

// 4. Verify: fetch the configured webhook URL + (redacted) secret,
//    and list active triggers for this connected account.
console.log(`\n=== Step 4: verify ===`);
const webhookGet = await fetch(
  "https://backend.composio.dev/api/v3/org/project/webhook?type=trigger",
  { headers: { "x-api-key": apiKey } },
);
if (webhookGet.ok) {
  const webhookCfg = (await webhookGet.json()) as Record<string, unknown>;
  console.log(`project trigger webhook:`);
  console.log(JSON.stringify(redactSecrets(webhookCfg), null, 2));
} else {
  console.warn(
    `could not GET project webhook: ${webhookGet.status} ${webhookGet.statusText}`,
  );
}

const active = await composio.triggers.listActive({
  connectedAccountIds: [CONNECTED_ACCOUNT_ID],
});
const itemsField =
  (active as { items?: unknown[]; triggers?: unknown[] }).items ??
  (active as { triggers?: unknown[] }).triggers ??
  [];
console.log(`\nactive triggers on ${CONNECTED_ACCOUNT_ID}: ${itemsField.length}`);
for (const item of itemsField) {
  const o = item as Record<string, unknown>;
  console.log(
    `  id=${o.id ?? o.triggerNanoId ?? "?"}  slug=${o.triggerName ?? o.triggerSlug ?? "?"}  state=${o.state ?? o.status ?? "?"}`,
  );
}

console.log(`
=== Done ===

Next steps:
- Send a real email to envoy.assistant.demo@gmail.com from any other
  account. Within ~1 minute the API should log a POST /webhooks/gmail
  and the worker should process the agent-run job.
- If nothing arrives: check the Composio dashboard → Triggers tab and
  look for delivery logs on this trigger id.
- To disable: composio.triggers.disable("${created.triggerId}")
- To re-run this script with a new tunnel URL, just pass the new URL
  as the first arg — the project webhook update is idempotent and the
  trigger create is an upsert.
`);

function buildTriggerConfig(schema: Record<string, unknown>): Record<string, unknown> {
  // Try to be smart about Gmail's known config fields. If the schema
  // documents required fields, we satisfy them with conservative
  // defaults; everything optional is left to Composio's defaults.
  const required = Array.isArray((schema as { required?: unknown[] }).required)
    ? ((schema as { required?: string[] }).required ?? [])
    : [];
  const cfg: Record<string, unknown> = {};
  for (const key of required) {
    switch (key) {
      case "userId":
      case "user_id":
        cfg[key] = "me";
        break;
      case "interval":
        cfg[key] = 1; // minutes — Gmail trigger polls anyway
        break;
      case "labelIds":
      case "label_ids":
        cfg[key] = ["INBOX"];
        break;
      default:
        // Unknown required field — leave it out and let the API tell
        // us what's wrong. Better than guessing silently.
        console.warn(
          `note: trigger config required field "${key}" — not auto-filled, may need manual editing`,
        );
    }
  }
  return cfg;
}

function redactSecrets(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (
      typeof v === "string" &&
      /secret|signing|token/i.test(k) &&
      v.length > 8
    ) {
      out[k] = `${v.slice(0, 4)}…${v.slice(-4)} (redacted, len=${v.length})`;
    } else {
      out[k] = v;
    }
  }
  return out;
}
