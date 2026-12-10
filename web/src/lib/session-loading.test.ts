import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { RequestError } from "./api";
import {
  mergeStartupList,
  nextSelection,
  readOpenSession,
  rememberOpenSession,
  retryDelay,
  watchSessionList,
} from "./session-loading";

it("backs off from 250 ms to 1 s, 3 s, then 5 s with bounded jitter", () => {
  const attempts = [0, 1, 2, 3, 4, 50];
  expect(attempts.map((n) => retryDelay(n, 0))).toEqual([250, 1000, 3000, 5000, 5000, 5000]);
  expect(attempts.map((n) => retryDelay(n, 1))).toEqual([300, 1200, 3600, 6000, 6000, 6000]);
});

it("pauses retries while hidden, resets on success, resumes online and stops on refusal", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });

  const browser = Object.assign(new EventTarget(), {
    location: new URL("https://dolly.example/"),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", doc);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  const failure = new Error("network error");

  const load = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(new RequestError("forbidden", 403));

  const failed = vi.fn();
  const list = watchSessionList(load, failed);

  try {
    await vi.advanceTimersByTimeAsync(0);
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);

    browser.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(300); // The success reset the next failure to the first wait.
    expect(load).toHaveBeenCalledTimes(4);
    browser.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(failed).toHaveBeenLastCalledWith({
      message: "Could not sync sessions: forbidden",
      retrying: false,
    });
    expect(load).toHaveBeenCalledTimes(5);
  } finally {
    list.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe("selection after a successful list", () => {
  const row = { model: "gpt-6-sol", title: "Task", repository: "", updatedAt: 1 };

  const saved = [
    { ...row, id: "last", promptedAt: 10 },
    { ...row, id: "remembered", promptedAt: 5 },
    { ...row, id: "newer-unprompted", updatedAt: 20 },
  ];

  it("opens the latest prompted session only on an undecided root", () => {
    expect(nextSelection(saved, undefined, "", true)).toBe("last");
    expect(nextSelection(saved, "", "", true)).toBe("");
    expect(nextSelection(saved, undefined, "", false)).toBe("");
    expect(nextSelection(saved, "linked", "", false)).toBe("linked");
    expect(nextSelection(saved, "picked", "remembered", true)).toBe("picked");
  });

  it("opens the same session for a public id typed in another case", () => {
    // A legacy UUID link, and a remembered choice from before the case rule: both are the same
    // session as the lower-case row the list carries.
    expect(nextSelection(saved, "3F0C9A52-6B1E-4D7A-9C2F-8A1B2C3D4E5F", "", false)).toBe(
      "3f0c9a52-6b1e-4d7a-9c2f-8a1b2c3d4e5f",
    );
    const withMinted = [...saved, { ...row, id: "abcdef123456", promptedAt: 1 }];

    expect(nextSelection(withMinted, undefined, "ABCDEF123456", true)).toBe("abcdef123456");
    // A decimal conversation id has no case to normalise.
    expect(nextSelection(saved, "12", "", false)).toBe("12");
  });

  it("revalidates only a provisional cache choice", () => {
    expect(nextSelection(saved, undefined, "remembered", true)).toBe("remembered");
    expect(nextSelection(saved, undefined, "missing", true)).toBe("last");
    const archived = saved.map((item) => ({ ...item, archived: item.id === "remembered" }));
    // The feed discards an invalid provisional id, without opening the fallback until Back.
    expect(nextSelection(archived, undefined, "remembered", false)).toBe("");
    expect(nextSelection(archived, undefined, "remembered", true)).toBe("last");
    expect(nextSelection(archived, "remembered", "", false)).toBe("remembered");
    expect(nextSelection([], undefined, "missing", true)).toBe("");
  });
});

it("preserves local edits, unsets and creates without rolling back fresh rows", () => {
  const row = { id: "open", model: "gpt-6-sol", title: "before", repository: "", updatedAt: 1 };
  const pinned = { ...row, pinnedAt: 2 };
  const removed = { ...row, id: "gone" };
  const created = { ...row, id: "created" };
  const discovered = { ...row, id: "new-on-server" };
  const fresh = { ...pinned, archived: true, title: "renamed" };
  expect(
    mergeStartupList(
      [pinned, removed],
      [{ ...row, updatedAt: 42 }, { ...removed, updatedAt: 42 }, created],
      [fresh, discovered],
    ),
  ).toEqual([{ ...row, archived: true, title: "renamed", updatedAt: 42 }, discovered, created]);
});

describe("the last open session", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("round-trips the id beside, not inside, the cached list", () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    });
    expect(readOpenSession()).toBe("");
    rememberOpenSession("older");
    expect(readOpenSession()).toBe("older");
  });

  it("ignores bad JSON, unexpected shapes, and unavailable storage", () => {
    for (const raw of ["not json", "null", "[]", '{"sessionId":7}']) {
      vi.stubGlobal("localStorage", { getItem: () => raw });
      expect(readOpenSession()).toBe("");
    }

    vi.stubGlobal("localStorage", undefined);
    expect(readOpenSession()).toBe("");
    expect(() => rememberOpenSession("id")).not.toThrow();
  });
});
