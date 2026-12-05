import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { RequestError } from "./api";
import {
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
    expect(nextSelection(saved, "", "", true)).toBe("last");
    expect(nextSelection(saved, "", "", false)).toBe("");
    expect(nextSelection(saved, "linked", "", false)).toBe("linked");
    expect(nextSelection(saved, "picked", "remembered", true)).toBe("picked");
  });

  it("revalidates only a provisional cache choice", () => {
    expect(nextSelection(saved, "remembered", "remembered", true)).toBe("remembered");
    expect(nextSelection(saved, "missing", "missing", true)).toBe("last");
    const archived = saved.map((item) => ({ ...item, archived: item.id === "remembered" }));
    expect(nextSelection(archived, "remembered", "remembered", true)).toBe("last");
    expect(nextSelection(archived, "remembered", "", false)).toBe("remembered");
    expect(nextSelection([], "missing", "missing", true)).toBe("");
  });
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
