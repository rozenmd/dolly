import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  canonicalSessionId,
  isLegacyUuid,
  isLocalConversationId,
  isObjectSessionId,
  mintObjectSessionId,
  mintPublicId,
  parsePublicId,
  publicIdOf,
  sessionObjectName,
} from "../src/session-id";
import { asPublicId } from "./session-id";

/**
 * The identifier boundary itself: a public session id is a 12-character lower-case NanoID (never
 * all digits) for a session hosted in `owner`, a 16-character one of the same alphabet for a session
 * hosted in its own object, or a legacy lower-case UUID, a session object is `session-<public id>`,
 * and a conversation id is a canonical decimal integer. `test/session-home.test.ts` and
 * `test/session-object.test.ts` prove the rules through real objects and the Worker's routes.
 */

const UUID = "3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5f";

/** A token of `length` lower-case letters, which is a NanoID shape at 12 and 16 only. */
const letters = (length: number) => "abcdefghijklmnopqrstuvwxyz".repeat(2).slice(0, length);

afterEach(() => vi.restoreAllMocks());

describe("mintPublicId", () => {
  it("mints 12 lower-case URL-safe characters, and a new one every time", () => {
    const first = mintPublicId();
    const second = mintPublicId();

    expect(first).toMatch(/^[0-9a-z]{12}$/);
    expect(first).not.toMatch(/^[0-9]+$/);
    expect(second).not.toBe(first);
    expect(parsePublicId(first)).toBe(first);
    expect(isLegacyUuid(first)).toBe(false);
    // The shape of a session in `owner`, never the object-hosted one.
    expect(isObjectSessionId(first)).toBe(false);
  });

  it("mints many distinct ids", () => {
    const seen = new Set<string>();

    for (let i = 0; i < 400; i++) seen.add(mintPublicId());

    expect(seen.size).toBe(400);
  });

  it("rejects bytes at or above 252, so no symbol is likelier than another", () => {
    let calls = 0;

    // SAFETY: the spy keeps the real signature; the production code only passes a Uint8Array.
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((bytes: Uint8Array) => {
      calls += 1;

      // 252..255 are the four byte values that would bias `% 36`; a whole draw of them is
      // rejected and the next draw is used instead.
      bytes.fill(calls === 1 ? 255 : 10);

      return bytes;
    }) as typeof crypto.getRandomValues);

    expect(mintPublicId()).toBe("aaaaaaaaaaaa");
    expect(calls).toBe(2);
  });

  it("re-rolls an all-digit draw, which would read as a conversation id", () => {
    let calls = 0;

    // SAFETY: the spy keeps the real signature; the production code only passes a Uint8Array.
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((bytes: Uint8Array) => {
      calls += 1;

      // The first draw is all zeros: twelve `0`s, an all-digit id. The second is all `a`s.
      bytes.fill(calls === 1 ? 0 : 10);

      return bytes;
    }) as typeof crypto.getRandomValues);

    expect(mintPublicId()).toBe("aaaaaaaaaaaa");
    expect(calls).toBe(2);
  });
});

describe("mintObjectSessionId", () => {
  it("mints 16 lower-case URL-safe characters, never all digits", () => {
    const first = mintObjectSessionId();
    const second = mintObjectSessionId();

    expect(first).toMatch(/^[0-9a-z]{16}$/);
    expect(first).not.toMatch(/^[0-9]+$/);
    expect(second).not.toBe(first);
    expect(parsePublicId(first)).toBe(first);
    expect(isLegacyUuid(first)).toBe(false);
    // Its length is the one mark that says the session lives in its own object.
    expect(isObjectSessionId(first)).toBe(true);
  });

  it("mints many distinct ids, every one the object-hosted length", () => {
    const seen = new Set<string>();

    for (let i = 0; i < 400; i++) {
      const id = mintObjectSessionId();

      expect(id).toHaveLength(16);
      seen.add(id);
    }

    expect(seen.size).toBe(400);
  });

  it("rejects bytes at or above 252 and re-rolls an all-digit draw, as the 12-character mint does", () => {
    let calls = 0;

    // SAFETY: the spy keeps the real signature; the production code only passes a Uint8Array.
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((bytes: Uint8Array) => {
      calls += 1;

      // A rejected draw, then sixteen zeros (an all-digit id, thrown away), then sixteen `a`s.
      if (calls === 1) bytes.fill(255);
      else bytes.fill(calls === 2 ? 0 : 10);

      return bytes;
    }) as typeof crypto.getRandomValues);

    expect(mintObjectSessionId()).toBe("aaaaaaaaaaaaaaaa");
    expect(calls).toBe(3);
  });
});

describe("parsePublicId", () => {
  it("accepts a minted NanoID", () => {
    const id = mintPublicId();

    expect(parsePublicId(id)).toBe(id);
    expect(parsePublicId(id.toUpperCase())).toBe(id);
  });

  it("accepts a minted 16-character id, and normalises it to lower case", () => {
    const id = mintObjectSessionId();

    expect(parsePublicId(id)).toBe(id);
    expect(parsePublicId(id.toUpperCase())).toBe(id);
    expect(parsePublicId("abcdefghij123456")).toBe("abcdefghij123456");
    expect(parsePublicId("ABCDEFGHIJ123456")).toBe("abcdefghij123456");
  });

  it("accepts a legacy UUID, and normalises it to lower case", () => {
    expect(parsePublicId(UUID)).toBe(UUID);
    expect(parsePublicId(UUID.toUpperCase())).toBe(UUID);
    expect(parsePublicId("3F0C9A52-6b1e-4D7a-9c2f-8A1B2C3D4E5F")).toBe(UUID);
    expect(isLegacyUuid(asPublicId(UUID))).toBe(true);
  });

  it("tells the three forms apart", () => {
    const minted = mintPublicId();
    const hosted = mintObjectSessionId();

    expect(isLegacyUuid(minted)).toBe(false);
    expect(isLegacyUuid(hosted)).toBe(false);
    expect(isLegacyUuid(asPublicId(UUID))).toBe(true);
    expect(isObjectSessionId(minted)).toBe(false);
    expect(isObjectSessionId(hosted)).toBe(true);
    expect(isObjectSessionId(asPublicId(UUID))).toBe(false);
  });

  it("refuses an all-digit string, which is a conversation id and never a public one", () => {
    expect(parsePublicId("12")).toBeUndefined();
    expect(parsePublicId("90001")).toBeUndefined();
    expect(parsePublicId("007")).toBeUndefined();
    expect(parsePublicId("123456789012")).toBeUndefined();
    expect(parsePublicId("000000000000")).toBeUndefined();
    // The 16-character form is never all digits either: such a string is a conversation id.
    expect(parsePublicId("1234567890123456")).toBeUndefined();
    expect(parsePublicId("0000000000000000")).toBeUndefined();
  });

  it("refuses empty text", () => {
    expect(parsePublicId("")).toBeUndefined();
    expect(parsePublicId("   ")).toBeUndefined();
  });

  it("refuses a bare session- prefix and a prefixed id", () => {
    expect(parsePublicId("session-")).toBeUndefined();
    expect(parsePublicId(`session-${UUID}`)).toBeUndefined();
    expect(parsePublicId(`session-${mintPublicId()}`)).toBeUndefined();
    expect(parsePublicId(`session-${mintObjectSessionId()}`)).toBeUndefined();
  });

  it("refuses a string of the wrong length or alphabet", () => {
    expect(parsePublicId("abc123")).toBeUndefined();
    expect(parsePublicId("abc1234567890")).toBeUndefined();
    expect(parsePublicId("abc-12345678")).toBeUndefined();
    expect(parsePublicId("ABC123def456")).toBe("abc123def456");

    // Only the two minted lengths are NanoIDs: nothing between them and nothing around them.
    for (const length of [1, 11, 13, 14, 15, 17, 18, 20, 24, 32, 36]) {
      expect(parsePublicId(letters(length))).toBeUndefined();
      // One letter in a long run of digits is not enough to make one a NanoID either.
      expect(parsePublicId(`${letters(length - 1)}1`)).toBeUndefined();
    }

    expect(parsePublicId(letters(12))).toBe(letters(12));
    expect(parsePublicId(letters(16))).toBe(letters(16));

    // Upper-case letters are not part of the alphabet until the id is folded.
    expect(parsePublicId(letters(16).toUpperCase())).toBe(letters(16));

    // A legacy UUID that is not 8-4-4-4-12 hex.
    expect(parsePublicId("3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5")).toBeUndefined();
    expect(parsePublicId(`{${UUID}}`)).toBeUndefined();
    expect(parsePublicId(`urn:uuid:${UUID}`)).toBeUndefined();
  });
});

describe("isObjectSessionId", () => {
  it("answers from the shape alone: 16 lower-case [0-9a-z] characters, never all digits", () => {
    expect(isObjectSessionId(mintObjectSessionId())).toBe(true);
    expect(isObjectSessionId("abcdefghij123456")).toBe(true);
    expect(isObjectSessionId("abcdefghijklmnop")).toBe(true);

    // A session in `owner`, a conversation id, a legacy UUID.
    expect(isObjectSessionId(mintPublicId())).toBe(false);
    expect(isObjectSessionId("1234567890123456")).toBe(false);
    expect(isObjectSessionId(UUID)).toBe(false);

    // Nothing else is the shape, including the lengths either side.
    expect(isObjectSessionId("")).toBe(false);
    expect(isObjectSessionId(letters(15))).toBe(false);
    expect(isObjectSessionId(letters(17))).toBe(false);
    expect(isObjectSessionId(`session-${mintObjectSessionId()}`)).toBe(false);
    expect(isObjectSessionId("abcdefghij12345-")).toBe(false);
    // The canonical form is lower case: a caller folds a URL's id first (canonicalSessionId).
    expect(isObjectSessionId("ABCDEFGHIJ123456")).toBe(false);
  });
});

describe("sessionObjectName and publicIdOf", () => {
  it("round-trips a minted public id", () => {
    const id = mintPublicId();

    expect(sessionObjectName(id)).toBe(`session-${id}`);
    expect(publicIdOf(sessionObjectName(id))).toBe(id);
  });

  it("round-trips an object-hosted 16-character id, which is what names its object", () => {
    const id = mintObjectSessionId();

    expect(sessionObjectName(id)).toBe(`session-${id}`);
    expect(publicIdOf(sessionObjectName(id))).toBe(id);
    expect(publicIdOf(`session-${id.toUpperCase()}`)).toBeUndefined();
  });

  it("round-trips a legacy UUID, which only a pre-existing session could carry", () => {
    expect(sessionObjectName(asPublicId(UUID))).toBe(`session-${UUID}`);
    expect(publicIdOf(`session-${UUID}`)).toBe(UUID);
  });

  it("names no session object for any other name", () => {
    expect(publicIdOf("owner")).toBeUndefined();
    expect(publicIdOf("")).toBeUndefined();
    expect(publicIdOf("session-")).toBeUndefined();
    expect(publicIdOf("session-12")).toBeUndefined();
    expect(publicIdOf("session-007")).toBeUndefined();
    expect(publicIdOf("session-123456789012")).toBeUndefined();
    expect(publicIdOf("session-1234567890123456")).toBeUndefined();
    expect(publicIdOf(`session-${letters(15)}`)).toBeUndefined();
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
    expect(isLocalConversationId(mintPublicId())).toBe(false);
    expect(isLocalConversationId(mintObjectSessionId())).toBe(false);
  });
});

describe("canonicalSessionId", () => {
  it("lower-cases a public id and leaves every other id alone", () => {
    const minted = mintPublicId();
    const hosted = mintObjectSessionId();

    expect(canonicalSessionId(minted)).toBe(minted);
    expect(canonicalSessionId(hosted)).toBe(hosted);
    expect(canonicalSessionId(hosted.toUpperCase())).toBe(hosted);
    expect(canonicalSessionId(UUID.toUpperCase())).toBe(UUID);
    expect(canonicalSessionId(UUID)).toBe(UUID);
    expect(canonicalSessionId("12")).toBe("12");
    expect(canonicalSessionId("007")).toBe("007");
    expect(canonicalSessionId("owner")).toBe("owner");
    expect(canonicalSessionId("")).toBe("");
  });
});
