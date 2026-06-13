import { randomUUID } from "node:crypto";

export function parseLocalPart(address: string): string | null {
  const at = address.indexOf("@");
  if (at <= 0) return null;
  const local = address.slice(0, at).trim().toLowerCase();
  return local.length > 0 ? local : null;
}

export function normalizeReplySubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed === "") return "Re:";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

export function buildReferencesChain(
  prior: string[] | undefined,
  inboundMessageId: string,
): string[] {
  const base = prior ?? [];
  if (base.includes(inboundMessageId)) return base;
  return [...base, inboundMessageId];
}

export function generateMessageId(domain: string): string {
  return `<${randomUUID()}@${domain}>`;
}
