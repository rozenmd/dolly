import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { AuthDevice } from "../../../src/auth-contract";
import {
  authNotice,
  buildId,
  buildWatch,
  countryName,
  deviceDetail,
  deviceLabel,
  devicesView,
  lastUsedText,
  onBuildChanged,
  onSignedOut,
  pollSignIn,
  reportBuild,
  reportSignedOut,
  type SignInAnswer,
} from "./auth-state";

afterEach(() => {
  vi.useRealTimers();
});

/** One row of `GET /api/auth/devices`, as src/auth-contract.ts names it. */
function device(change: Partial<AuthDevice> = {}): AuthDevice {
  return {
    id: "abcdefghijklmnopqrstuv",
    label: "Chrome on macOS",
    country: "IE",
    createdAt: Date.parse("2026-03-12T09:00:00Z"),
    lastUsedAt: Date.parse("2026-03-12T10:00:00Z"),
    adopted: false,
    current: false,
    ...change,
  };
}

const noon = Date.parse("2026-03-12T11:00:00Z");

/** In-memory {@link BuildStore}: what one tab has seen, kept across a simulated reload. */
function store(ids: readonly string[] = []) {
  let held = ids;

  return {
    read: () => held,
    write: (next: readonly string[]) => {
      held = next;
    },
    ids: () => held,
  };
}

describe("build stamps", () => {
  it("names a build only when the answer carries one that is not unknown", () => {
    expect(buildId("abc1234")).toBe("abc1234");
    expect(buildId(" abc1234 ")).toBe("abc1234");
    expect(buildId("unknown")).toBeUndefined();
    expect(buildId("")).toBeUndefined();
    expect(buildId(null)).toBeUndefined();
    expect(buildId(undefined)).toBeUndefined();
  });

  it("adopts the first meaningful id as the build the page runs, without prompting", () => {
    const watch = buildWatch(store());

    expect(watch.see("aaaaaaa")).toBe(false);
    expect(watch.running()).toBe("aaaaaaa");
    // The page never prompts for the build it loaded from.
    expect(watch.see("aaaaaaa")).toBe(false);
  });

  it("prompts once for a new build, and once per distinct new id at most", () => {
    const watch = buildWatch(store());

    watch.see("aaaaaaa");
    expect(watch.see("bbbbbbb")).toBe(true);
    // The deploy's mixed answers alternate: the flip back is known, and so is the new id.
    expect(watch.see("aaaaaaa")).toBe(false);
    expect(watch.see("bbbbbbb")).toBe(false);
    expect(watch.see("aaaaaaa")).toBe(false);
    expect(watch.see("bbbbbbb")).toBe(false);
    // A third build is news once.
    expect(watch.see("ccccccc")).toBe(true);
    expect(watch.see("ccccccc")).toBe(false);
  });

  it("never prompts across unknown, blank or absent stamps", () => {
    const watch = buildWatch(store());

    // Unknown before any build: still no baseline, and nothing to compare.
    expect(watch.see("unknown")).toBe(false);
    expect(watch.see("")).toBe(false);
    expect(watch.see(null)).toBe(false);
    expect(watch.running()).toBeUndefined();

    expect(watch.see("aaaaaaa")).toBe(false);
    // Known to unknown, and back: the server not naming a build is not a deploy.
    expect(watch.see("unknown")).toBe(false);
    expect(watch.see("bbbbbbb")).toBe(true);
    expect(watch.see("unknown")).toBe(false);
    expect(watch.see("bbbbbbb")).toBe(false);
  });

  it("does not prompt again after a reload, whichever side of the deploy answers", () => {
    const tab = store();
    const first = buildWatch(tab);

    first.see("aaaaaaa");
    expect(first.see("bbbbbbb")).toBe(true);

    // The reload: a new page in the same tab, answering from either build of the mix.
    const reloaded = buildWatch(tab);

    expect(reloaded.see("bbbbbbb")).toBe(false);
    expect(reloaded.see("aaaaaaa")).toBe(false);
    expect(reloaded.see("bbbbbbb")).toBe(false);
    expect(reloaded.running()).toBe("aaaaaaa");

    // A deploy after the reload is still news, once.
    expect(reloaded.see("ccccccc")).toBe(true);
    expect(reloaded.see("ccccccc")).toBe(false);
  });

  it("tells every listener once per new build, and stops when unsubscribed", () => {
    const seen: string[] = [];
    const stop = onBuildChanged((build) => seen.push(build));

    // Whichever answer another test left behind, this value is the one answering from here.
    reportBuild("test-baseline");
    const settled = seen.length;

    reportBuild("test-baseline");
    reportBuild(null);
    reportBuild("unknown");
    expect(seen).toHaveLength(settled);

    reportBuild("test-newer");
    expect(seen.slice(settled)).toEqual(["test-newer"]);

    stop();
    reportBuild("test-newest");
    expect(seen.slice(settled)).toEqual(["test-newer"]);
  });
});

describe("the revoked sign-in signal", () => {
  it("notifies each subscriber until it unsubscribes", () => {
    const listener = vi.fn();
    const stop = onSignedOut(listener);

    reportSignedOut();
    expect(listener).toHaveBeenCalledTimes(1);

    stop();
    reportSignedOut();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("shows the signed-out notice instead of a reload prompt, and one at most", () => {
    expect(authNotice({ buildChanged: false, signedOut: false })).toBeNull();
    expect(authNotice({ buildChanged: true, signedOut: false })).toBe("build");
    expect(authNotice({ buildChanged: false, signedOut: true })).toBe("signed-out");
    expect(authNotice({ buildChanged: true, signedOut: true })).toBe("signed-out");
  });
});

describe("the signed-in browsers block", () => {
  it("loads, then lists the browsers with their texts and the one asking marked", () => {
    const loading = devicesView({
      hasSid: true,
      loading: false,
      failure: null,
      devices: null,
      pending: null,
      failed: null,
      confirming: false,
      now: noon,
    });

    expect(loading.kind).toBe("loading");

    const view = devicesView({
      hasSid: true,
      loading: false,
      failure: null,
      devices: [
        device({ id: "current-browser-id-22", current: true, label: "Chrome on macOS" }),
        device({ id: "other-browser-id-22", label: "", country: null }),
      ],
      pending: null,
      failed: null,
      confirming: false,
      now: noon,
    });

    expect(view.kind === "ready" && view.rows).toEqual([
      {
        id: "current-browser-id-22",
        label: "Chrome on macOS",
        detail: "Signed in 12 Mar 2026 · Last used 1 hour ago · Ireland",
        current: true,
        state: "idle",
      },
      {
        id: "other-browser-id-22",
        label: "Unknown device",
        detail: "Signed in 12 Mar 2026 · Last used 1 hour ago",
        current: false,
        state: "idle",
      },
    ]);
  });

  it("is unsupported on an older server: no sid, or a 404 from the route", () => {
    const base = {
      loading: false,
      devices: null,
      pending: null,
      failed: null,
      confirming: false,
      now: noon,
    };

    expect(devicesView({ ...base, hasSid: false, failure: null }).kind).toBe("unsupported");
    expect(devicesView({ ...base, hasSid: true, failure: 404 }).kind).toBe("unsupported");
  });

  it("is an error to retry for any other failure, never an empty list", () => {
    const base = {
      hasSid: true,
      loading: false,
      devices: null,
      pending: null,
      failed: null,
      confirming: false,
      now: noon,
    };

    // A 502 is the server failing to answer, not a browser list that came back empty.
    expect(devicesView({ ...base, failure: 502 }).kind).toBe("error");
    expect(devicesView({ ...base, failure: 0 }).kind).toBe("error");
  });

  it("marks the row being signed out, and the one whose sign-out failed", () => {
    const base = {
      hasSid: true,
      loading: false,
      failure: null,
      devices: [device({ id: "one" }), device({ id: "two" })],
      confirming: false,
      now: noon,
    };

    const pending = devicesView({ ...base, pending: "one", failed: null });
    const failed = devicesView({ ...base, pending: null, failed: "two" });

    expect(pending.kind === "ready" && pending.rows.map((row) => row.state)).toEqual([
      "pending",
      "idle",
    ]);
    expect(failed.kind === "ready" && failed.rows.map((row) => row.state)).toEqual([
      "idle",
      "failed",
    ]);
  });

  it("keeps a failed sign-out everywhere on screen, open and retryable", () => {
    const base = {
      hasSid: true,
      loading: false,
      failure: null,
      devices: [device({ id: "one" })],
      pending: null,
      now: noon,
    };

    const idle = devicesView({ ...base, failed: null, confirming: false });

    expect(idle.kind === "ready" && idle.confirming).toBe(false);
    expect(idle.kind === "ready" && idle.everywhereFailed).toBe(false);

    // The click opens the confirmation; a refusal must not close the row its message lives in.
    const opened = devicesView({ ...base, failed: null, confirming: true });

    expect(opened.kind === "ready" && opened.confirming).toBe(true);

    const refused = devicesView({ ...base, failed: "everywhere", confirming: false });

    expect(refused.kind === "ready" && refused.confirming).toBe(true);
    expect(refused.kind === "ready" && refused.everywhereFailed).toBe(true);

    // A row's own failure is a row message, not the confirmation's.
    const row = devicesView({ ...base, failed: "one", confirming: false });

    expect(row.kind === "ready" && row.everywhereFailed).toBe(false);
    expect(row.kind === "ready" && row.confirming).toBe(false);
  });
});

describe("device texts", () => {
  it("leaves out the parts a device has none of", () => {
    const row = device({ country: null });

    expect(deviceDetail(row, noon)).toBe("Signed in 12 Mar 2026 · Last used 1 hour ago");
    expect(deviceDetail(device({ country: "NZ" }), noon)).toBe(
      "Signed in 12 Mar 2026 · Last used 1 hour ago · New Zealand",
    );
  });

  it("names the country from its two-letter code, and keeps an unknown one as it is", () => {
    expect(countryName("IE")).toBe("Ireland");
    expect(countryName("ie")).toBe("Ireland");
    expect(countryName(null)).toBe("");
    // Not a region: the code is still what the server said.
    expect(countryName("ZZ")).toBe("ZZ");
  });

  it("renders a label as text, naming the ones the server could not read", () => {
    expect(deviceLabel("  Firefox on macOS ")).toBe("Firefox on macOS");
    expect(deviceLabel("")).toBe("Unknown device");
    expect(deviceLabel("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
  });

  it("says how long ago a device was last used, then names the day", () => {
    expect(lastUsedText(noon - 20_000, noon)).toBe("Last used just now");
    expect(lastUsedText(noon - 60_000, noon)).toBe("Last used 1 minute ago");
    expect(lastUsedText(noon - 10 * 60_000, noon)).toBe("Last used 10 minutes ago");
    expect(lastUsedText(noon - 2 * 3_600_000, noon)).toBe("Last used 2 hours ago");
    expect(lastUsedText(noon - 2 * 86_400_000, noon)).toBe("Last used 2 days ago");
    expect(lastUsedText(Date.parse("2026-01-04T11:00:00Z"), noon)).toBe("Last used 4 Jan 2026");
  });
});

/** A check that failed with an HTTP status, as `RequestError` reports one. */
class FailedCheck extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The HTTP status of a failed check, read the way github.tsx reads a `RequestError`. */
const status = (cause: Error) => (cause instanceof FailedCheck ? cause.status : undefined);

/** The answer one `GET /auth/github` check gives, or the failure it threw. */
type Answer = SignInAnswer | Error;

function codes(answers: Answer[]) {
  return vi.fn(async () => {
    const answer = answers.shift();

    if (answer === undefined) throw new Error("the loop asked more often than the test planned");

    if (answer instanceof Error) throw answer;

    return answer;
  });
}

const awaiting = { state: "awaiting_code" as const, login: undefined };

describe("the GitHub sign-in poll loop", () => {
  it("polls until GitHub says the code was approved", async () => {
    vi.useFakeTimers();
    const check = codes([{ ...awaiting }, { state: "signed_in", login: "octocat" }]);
    const signedIn = vi.fn(async () => null);
    const emit = vi.fn();

    const loop = pollSignIn({ pollAfterSeconds: 1, check, signedIn, status, emit });

    // Started, not asked yet: the first check waits out the code's poll interval.
    expect(check).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).toHaveBeenCalledWith({ type: "signed-in", login: "octocat" });

    // Approved is the end of the attempt: no further checks.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it("reads /api/auth once when the status route answers 502, and goes in when that says signed in", async () => {
    vi.useFakeTimers();

    const check = codes([new FailedCheck("Bad gateway", 502)]);
    const signedIn = vi.fn(async () => "octocat");
    const emit = vi.fn();

    const loop = pollSignIn({ pollAfterSeconds: 1, check, signedIn, status, emit });

    await vi.advanceTimersByTimeAsync(1000);

    // One check of /api/auth, not a second poll of the status route.
    expect(signedIn).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: "signed-in", login: "octocat" });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(signedIn).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it("keeps polling when a 502's /api/auth check says this browser is still signed out", async () => {
    vi.useFakeTimers();

    const check = codes([
      new FailedCheck("Bad gateway", 502),
      { state: "signed_in", login: "octocat" },
    ]);

    const signedIn = vi.fn(async () => null);
    const emit = vi.fn();

    const loop = pollSignIn({ pollAfterSeconds: 1, check, signedIn, status, emit });

    await vi.advanceTimersByTimeAsync(1000);
    expect(signedIn).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).toHaveBeenCalledWith({ type: "signed-in", login: "octocat" });
    loop.stop();
  });

  it("ends the attempt on a 403, without another check", async () => {
    vi.useFakeTimers();

    const check = codes([new FailedCheck("This account cannot sign in.", 403)]);
    const signedIn = vi.fn(async () => "octocat");
    const emit = vi.fn();

    const loop = pollSignIn({ pollAfterSeconds: 1, check, signedIn, status, emit });

    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).toHaveBeenCalledWith({
      type: "ended",
      message: "This account cannot sign in.",
    });

    // A refusal is final: neither /api/auth nor another poll follows it.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signedIn).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it("pauses after repeated failures, then asks again on the same code", async () => {
    vi.useFakeTimers();

    const down = new Error("Network error");
    const check = codes([down, down, { state: "signed_in", login: "octocat" }]);
    const signedIn = vi.fn(async () => null);
    const emit = vi.fn();

    const loop = pollSignIn({ pollAfterSeconds: 1, check, signedIn, status, failures: 2, emit });

    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(emit).toHaveBeenCalledWith({ type: "paused", message: "Network error" });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it("drops the answer to a check that was cancelled", async () => {
    vi.useFakeTimers();

    let settle: (answer: SignInAnswer) => void = () => {};

    const check = vi.fn(
      async () =>
        new Promise<SignInAnswer>((resolve) => {
          settle = resolve;
        }),
    );

    const emit = vi.fn();

    const loop = pollSignIn({
      pollAfterSeconds: 1,
      check,
      signedIn: async () => null,
      status,
      emit,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(1);

    // Cancel: the answer that arrives afterwards belongs to an abandoned attempt.
    loop.stop();
    settle({ state: "signed_in", login: "octocat" });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(emit).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(1);
  });
});
