import { describe, expect, it } from "vite-plus/test";
import {
  canonicalSessionId,
  isLocalConversationId,
  mintPublicId,
  parsePublicId,
  publicIdOf,
  sessionObjectName,
} from "../src/session-id";

/**
 * The identifier boundary itself: a public session id is a canonical lower-case UUID and nothing
 * else, a session object is `session-<public id>` and nothing else, and a conversation id is a
 * canonical decimal integer. `test/session-home.test.ts` and `test/session-object.test.ts` prove
 * the same rules through real objects and the Worker's routes.
 */

const UUID = "3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5f";

describe("parsePublicId", () => {
  it("keeps a canonical UUID", () => {
    expect(parsePublicId(UUID)).toBe(UUID);
  });

  it("answers the canonical lower-case form for a UUID in any case", () => {
    expect(parsePublicId(UUID.toUpperCase())).toBe(UUID);
    expect(parsePublicId("3F0C9A52-6b1e-4D7a-9c2f-8A1B2C3D4E5F")).toBe(UUID);
  });

  it("refuses a decimal id, which is a conversation id and never a public one", () => {
    expect(parsePublicId("12")).toBeUndefined();
    expect(parsePublicId("90001")).toBeUndefined();
    expect(parsePublicId("007")).toBeUndefined();
    expect(parsePublicId("-1")).toBeUndefined();
  });

  it("refuses empty text", () => {
    expect(parsePublicId("")).toBeUndefined();
    expect(parsePublicId("   ")).toBeUndefined();
  });

  it("refuses a bare session- prefix and a prefixed id", () => {
    expect(parsePublicId("session-")).toBeUndefined();
    expect(parsePublicId(`session-${UUID}`)).toBeUndefined();
  });

  it("refuses a UUID-shaped string that is not 8-4-4-4-12 hex", () => {
    expect(parsePublicId("3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5")).toBeUndefined();
    expect(parsePublicId("3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5fa")).toBeUndefined();
    expect(parsePublicId("3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5g")).toBeUndefined();
    expect(parsePublicId(`{${UUID}}`)).toBeUndefined();
    expect(parsePublicId(`urn:uuid:${UUID}`)).toBeUndefined();
  });
});

describe("mintPublicId", () => {
  it("mints a canonical public id, and a new one every time", () => {
    const first = mintPublicId();
    const second = mintPublicId();

    expect(parsePublicId(first)).toBe(first);
    expect(first).toBe(first.toLowerCase());
    expect(second).not.toBe(first);
  });
});

describe("sessionObjectName and publicIdOf", () => {
  it("round-trips a public id", () => {
    const id = mintPublicId();

    expect(sessionObjectName(id)).toBe(`session-${id}`);
    expect(publicIdOf(sessionObjectName(id))).toBe(id);
  });

  it("names no session object for any other name", () => {
    expect(publicIdOf("owner")).toBeUndefined();
    expect(publicIdOf("")).toBeUndefined();
    expect(publicIdOf("session-")).toBeUndefined();
    expect(publicIdOf("session-12")).toBeUndefined();
    expect(publicIdOf("session-007")).toBeUndefined();
    expect(publicIdOf(`session-${UUID.toUpperCase()}`)).toBeUndefined();
    expect(publicIdOf(`sessions-${UUID}`)).toBeUndefined();
    expect(publicIdOf(`rows-meter-${UUID}`)).toBeUndefined();
  });
});

describe("isLocalConversationId", () => {
  it("accepts the canonical decimal form", () => {
    expect(isLocalConversationId("0")).toBe(true);
    expect(isLocalConversationId("7")).toBe(true);
    expect(isLocalConversationId("90001")).toBe(true);
  });

  it("refuses everything that is not canonical decimal", () => {
    expect(isLocalConversationId("")).toBe(false);
    expect(isLocalConversationId("007")).toBe(false);
    expect(isLocalConversationId("00")).toBe(false);
    expect(isLocalConversationId("-1")).toBe(false);
    expect(isLocalConversationId("+1")).toBe(false);
    expect(isLocalConversationId(" 1")).toBe(false);
    expect(isLocalConversationId("1.5")).toBe(false);
    expect(isLocalConversationId("1e3")).toBe(false);
    expect(isLocalConversationId(UUID)).toBe(false);
  });
});

describe("canonicalSessionId", () => {
  it("lower-cases a public id and leaves every other id alone", () => {
    expect(canonicalSessionId(UUID.toUpperCase())).toBe(UUID);
    expect(canonicalSessionId(UUID)).toBe(UUID);
    expect(canonicalSessionId("12")).toBe("12");
    expect(canonicalSessionId("007")).toBe("007");
    expect(canonicalSessionId("owner")).toBe("owner");
    expect(canonicalSessionId("")).toBe("");
  });
});
