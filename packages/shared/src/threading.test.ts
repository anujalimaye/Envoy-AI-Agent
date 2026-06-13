import { describe, expect, it } from "vitest";
import {
  buildReferencesChain,
  generateMessageId,
  normalizeReplySubject,
  parseLocalPart,
} from "./threading.js";

describe("parseLocalPart", () => {
  it("extracts the local part of an address", () => {
    expect(parseLocalPart("envoy@agents.localhost")).toBe("envoy");
  });

  it("lowercases the result", () => {
    expect(parseLocalPart("Envoy@Agents.Localhost")).toBe("envoy");
  });

  it("returns null for malformed input", () => {
    expect(parseLocalPart("nope")).toBeNull();
    expect(parseLocalPart("@nope")).toBeNull();
    expect(parseLocalPart("")).toBeNull();
  });
});

describe("normalizeReplySubject", () => {
  it("adds Re: when missing", () => {
    expect(normalizeReplySubject("hello")).toBe("Re: hello");
  });

  it("does not double-prefix Re:", () => {
    expect(normalizeReplySubject("Re: hello")).toBe("Re: hello");
    expect(normalizeReplySubject("RE: hello")).toBe("RE: hello");
  });

  it("handles empty subjects", () => {
    expect(normalizeReplySubject("")).toBe("Re:");
    expect(normalizeReplySubject("   ")).toBe("Re:");
  });
});

describe("buildReferencesChain", () => {
  it("starts a new chain when no prior", () => {
    expect(buildReferencesChain(undefined, "<a@x>")).toEqual(["<a@x>"]);
    expect(buildReferencesChain([], "<a@x>")).toEqual(["<a@x>"]);
  });

  it("appends to an existing chain", () => {
    expect(buildReferencesChain(["<a@x>"], "<b@x>")).toEqual(["<a@x>", "<b@x>"]);
  });

  it("does not duplicate an already-present id", () => {
    expect(buildReferencesChain(["<a@x>", "<b@x>"], "<b@x>")).toEqual([
      "<a@x>",
      "<b@x>",
    ]);
  });
});

describe("generateMessageId", () => {
  it("produces an RFC 5322-shaped Message-ID with the given domain", () => {
    const id = generateMessageId("agents.localhost");
    expect(id).toMatch(
      /^<[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@agents\.localhost>$/,
    );
  });

  it("produces a unique id each call", () => {
    const a = generateMessageId("agents.localhost");
    const b = generateMessageId("agents.localhost");
    expect(a).not.toBe(b);
  });
});
