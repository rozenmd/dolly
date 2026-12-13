import { describe, expect, it } from "vite-plus/test";
import {
  decodeSessionObjects,
  matchesSessionObjectsTarget,
  sessionObjectsTarget,
  sessionObjectsView,
} from "./session-objects";

describe("session object settings", () => {
  it("maps all on, all off, mixed and legacy values", () => {
    const allOn = sessionObjectsView(sessionObjectsTarget(true));
    expect(allOn.summary).toBe("All on");
    expect(allOn.switches.map(({ on }) => on)).toEqual(Array(6).fill(true));
    const allOff = sessionObjectsView(sessionObjectsTarget(false));
    expect(allOff.summary).toBe("All off");
    expect(allOff.switches.map(({ on }) => on)).toEqual(Array(6).fill(false));
    const mixed = sessionObjectsView({ enabled: false, github: true, automation: true });
    expect(mixed.summary).toBe("Mixed (2 of 6 on)");
    expect(mixed.switches.filter(({ on }) => on).map(({ key }) => key)).toEqual([
      "automation",
      "github",
    ]);
    expect(sessionObjectsView(decodeSessionObjects('{"enabled":true}')).summary).toBe(
      "Mixed (1 of 6 on)",
    );
    expect(sessionObjectsView(decodeSessionObjects('{"enabled":false}')).summary).toBe("All off");
  });

  it("distinguishes all, none and specific parents, including when ignored", () => {
    expect(sessionObjectsView({ enabled: true })).toMatchObject({
      parents: undefined,
      parentsIgnored: false,
    });
    expect(sessionObjectsView({ enabled: true, parents: [] })).toMatchObject({
      parents: [],
      parentsIgnored: false,
    });
    expect(sessionObjectsView({ enabled: false, parents: ["abc123def456", "42"] })).toMatchObject({
      parents: ["abc123def456", "42"],
      parentsIgnored: true,
    });
  });

  it("requires every explicit value and no parents for an exact readback", () => {
    const target = sessionObjectsTarget(false);
    expect(matchesSessionObjectsTarget(target, false)).toBe(true);
    expect(matchesSessionObjectsTarget({ ...target, parents: [] }, false)).toBe(false);
    expect(matchesSessionObjectsTarget({ enabled: false }, false)).toBe(false);
    expect(matchesSessionObjectsTarget({ ...target, web: true }, false)).toBe(false);
    expect(matchesSessionObjectsTarget(sessionObjectsTarget(true), true)).toBe(true);
  });

  it.each([
    "true",
    "{}",
    "not json",
    '{"enabled":"false"}',
    '{"enabled":false,"web":null}',
    '{"enabled":false,"parents":[42]}',
    '{"enabled":false,"parents":["not-a-session"]}',
    '{"enabled":false,"extra":true}',
  ])("rejects unreadable API data: %s", (text) => {
    expect(() => decodeSessionObjects(text)).toThrow("unexpected settings value");
  });
});
