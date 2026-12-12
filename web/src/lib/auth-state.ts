/**
 * The browser's half of dolly's sign-in.
 *
 * `src/auth-contract.ts` is the server's half: the device list, the build stamp, the close code a
 * revoked socket gets. This module holds what the page does with those words: the two signals a
 * reload prompt and the sign-in gate are raised from, the text a device row shows, the one banner
 * the app may show at a time, and the GitHub device-flow poll loop. `api.ts` feeds the signals
 * (every answer's build header, a revoked 401), the socket watchers feed the close code, and
 * `workspace-app.tsx`, `settings.tsx` and `github.tsx` render from them.
 *
 * Plain functions and closures with no React and no network of their own, so each behaviour can be
 * exercised without a browser.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AuthDevice } from "../../../src/auth-contract";

/* The two signals: a loaded page hearing that its build was replaced, or its sign-in revoked. */

type Listener<T> = (value: T) => void;

const buildListeners = new Set<Listener<string>>();
const signedOutListeners = new Set<Listener<null>>();

/**
 * The build id an answer names: the short commit the server was built from. `"unknown"`, a blank
 * and an absent stamp all mean "this server cannot say", which is not a build to compare.
 */
export function buildId(build: string | null | undefined) {
  const id = build?.trim();

  return id && id !== "unknown" ? id : undefined;
}

/** Where one tab keeps the build ids it has seen, so a reload is not prompted again. */
export type BuildStore = {
  readonly read: () => readonly string[];
  readonly write: (ids: readonly string[]) => void;
};

const buildStoreKey = "dolly.builds.v1";
const StoredBuilds = Schema.fromJsonString(Schema.Array(Schema.String));

/**
 * This tab's own record, in sessionStorage. A browser that refuses storage keeps the record for the
 * page it is on, which is still enough to prompt once.
 */
export function sessionBuilds(): BuildStore {
  let held: readonly string[] = [];

  return {
    read() {
      try {
        const stored = sessionStorage.getItem(buildStoreKey);

        if (!stored) return held;

        return Option.getOrElse(Schema.decodeUnknownOption(StoredBuilds)(stored), () => held);
      } catch {
        return held;
      }
    },
    write(ids) {
      held = ids;

      try {
        sessionStorage.setItem(buildStoreKey, JSON.stringify(ids));
      } catch {
        // No storage, or it is full: the page's own record is all this tab has.
      }
    },
  };
}

/**
 * The build ids this tab sees, and whether one is news worth a reload prompt.
 *
 * The baseline is the first meaningful id this tab ever saw — the build it loaded from — and it is
 * kept across reloads in the tab's store. A later id prompts at most once per distinct id: during a
 * deploy requests can alternate between the older and the newer Worker, so `A→B` prompts once,
 * `A→B→A→B` stays at one prompt, and a reload that answers from the other side of the mix does not
 * prompt again. Nothing here reloads the page; only the reader's click does.
 */
export function buildWatch(store: BuildStore = sessionBuilds()) {
  let seen = store.read();

  return {
    /** Notes one answer's stamp: whether it is a build this tab has not seen before. */
    see(build: string | null | undefined) {
      const id = buildId(build);

      // An unknown or absent stamp says nothing about a deploy, and changes nothing.
      if (!id || seen.includes(id)) return false;

      // The first id is the build this tab is running, not a reason to prompt about itself.
      if (seen.length === 0) {
        seen = [id];
        store.write(seen);

        return false;
      }

      seen = seen.concat(id);
      store.write(seen);

      return true;
    },
    /** The build this tab loaded from: the first meaningful id it saw. */
    running() {
      return seen[0];
    },
  };
}

const builds = buildWatch();

/**
 * Notes the `X-Dolly-Build` header of any answer (or `/api/auth`'s `build`), telling the page when a
 * build it has not seen before answered.
 */
export function reportBuild(build: string | null | undefined) {
  const id = buildId(build);

  if (!id || !builds.see(id)) return;

  for (const listener of buildListeners) listener(id);
}

/** The build this tab loaded from; `undefined` until an answer names one. */
export function runningBuild() {
  return builds.running();
}

/** Calls `listener` when a later answer reports a different build; returns the unsubscribe. */
export function onBuildChanged(listener: Listener<string>) {
  buildListeners.add(listener);

  return () => void buildListeners.delete(listener);
}

/**
 * Notes that this browser's sign-in is gone: a 401 carrying `code: "session_revoked"`, a socket
 * closed 4001, or the sessions feed's `{ type: "auth", state: "revoked" }` frame. The app answers
 * by reading `/api/auth` once and, when that says signed out, showing the gate.
 */
export function reportSignedOut() {
  for (const listener of signedOutListeners) listener(null);
}

/** Calls `listener` when a revoked sign-in is noted; returns the unsubscribe. */
export function onSignedOut(listener: Listener<null>) {
  signedOutListeners.add(listener);

  return () => void signedOutListeners.delete(listener);
}

/* The one banner the app shows at a time. */

export type AuthNotice = "build" | "signed-out" | null;

/**
 * Which banner the app shows, if any. The signed-out notice wins: on the gate it is the reason the
 * gate is there, and a reload prompt would replace that explanation. A build change is the only
 * other one, and neither can show beside the other.
 */
export function authNotice({
  buildChanged,
  signedOut,
}: {
  buildChanged: boolean;
  signedOut: boolean;
}) {
  if (signedOut) return "signed-out" as const;

  return buildChanged ? ("build" as const) : null;
}

/* The Account page's "Browsers signed in" block. */

/** What the Account page's device block renders: one of four whole states, or the rows. */
export type DevicesView =
  | { readonly kind: "unsupported" }
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | {
      readonly kind: "ready";
      readonly rows: readonly DeviceRow[];
      /** Whether the "sign out everywhere" confirmation row is showing. */
      readonly confirming: boolean;
      /** Whether the last sign-out-everywhere failed, so its message and retry are on screen. */
      readonly everywhereFailed: boolean;
    };

/** One browser's row: its texts, whether it is the one asking, and where its sign-out stands. */
export type DeviceRow = {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly current: boolean;
  readonly state: "idle" | "pending" | "failed";
};

/**
 * What the block shows, from the three things that can be true of the devices call. A server that
 * predates the list (no `sid` on `/api/auth`, or a 404 from the route) is unsupported rather than
 * broken; any other refusal or outage is an error the owner can retry — never an empty list.
 */
export function devicesView({
  hasSid,
  loading,
  failure,
  devices,
  pending,
  failed,
  confirming,
  now,
}: {
  readonly hasSid: boolean;
  readonly loading: boolean;
  readonly failure: number | null;
  readonly devices: readonly AuthDevice[] | null;
  readonly pending: string | null;
  readonly failed: string | null;
  readonly confirming: boolean;
  readonly now: number;
}): DevicesView {
  if (!hasSid || failure === 404) return { kind: "unsupported" };

  if (failure !== null) return { kind: "error" };

  if (devices === null) return { kind: "loading" };

  // A list still loading on a retry keeps the last answer's rows out of sight.
  if (loading) return { kind: "loading" };

  return {
    kind: "ready",
    // A sign-out everywhere that failed keeps its confirmation row open: that is where its message
    // is, and the action is retried from there. Losing it would fail silently.
    confirming: confirming || failed === "everywhere",
    everywhereFailed: failed === "everywhere",
    rows: devices.map((device) => ({
      id: device.id,
      label: deviceLabel(device.label),
      detail: deviceDetail(device, now),
      current: device.current,
      state: pending === device.id ? "pending" : failed === device.id ? "failed" : "idle",
    })),
  };
}

/** A device's label, as text: the server writes it from the User-Agent and it is never markup. */
export function deviceLabel(label: string) {
  const trimmed = label.trim();

  return trimmed === "" ? "Unknown device" : trimmed;
}

/** "Signed in 12 Mar 2026 · Last used 10 minutes ago · Ireland", leaving out what is absent. */
export function deviceDetail(device: AuthDevice, now: number) {
  return [
    `Signed in ${signedInText(device.createdAt)}`,
    lastUsedText(device.lastUsedAt, now),
    countryName(device.country),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The day a sign-in started, as "12 Mar 2026". */
export function signedInText(createdAt: number) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(createdAt);
}

/** How long ago a device last used its sign-in, in words: "Last used 10 minutes ago". */
export function lastUsedText(lastUsedAt: number, now: number) {
  const minutes = Math.floor(Math.max(0, now - lastUsedAt) / 60_000);

  if (minutes < 1) return "Last used just now";

  if (minutes < 60) return `Last used ${minutes} minute${minutes === 1 ? "" : "s"} ago`;

  const hours = Math.floor(minutes / 60);

  if (hours < 24) return `Last used ${hours} hour${hours === 1 ? "" : "s"} ago`;

  const days = Math.floor(hours / 24);

  if (days < 30) return `Last used ${days} day${days === 1 ? "" : "s"} ago`;

  return `Last used ${signedInText(lastUsedAt)}`;
}

/** A two-letter country code as its name ("IE" is "Ireland"); empty when there is no code. */
export function countryName(code: string | null) {
  if (!code) return "";

  const region = code.toUpperCase();

  // Anything but a two-letter code is not a region, so the server's text is all there is.
  if (!/^[A-Z]{2}$/.test(region)) return region;

  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(region);

    // A code with no region behind it resolves to "Unknown Region", which says less than the code.
    return name && name !== "Unknown Region" ? name : region;
  } catch {
    // A runtime without region names: the code itself still says something.
    return region;
  }
}

/* The GitHub device-flow poll loop. */

/** Consecutive failed checks before polling stops and asks the person to try again. */
export const MAX_POLL_FAILURES = 5;

/** The one field of each answer the loop reads; `api.ts`'s GitHubSignIn carries them. */
export type SignInAnswer = {
  readonly state: "awaiting_code" | "expired" | "signed_in";
  readonly login?: string;
};

/** What one poll attempt means for the sign-in screen. */
export type SignInEvent =
  | { readonly type: "signed-in"; readonly login: string }
  | { readonly type: "ended"; readonly message: string }
  | { readonly type: "paused"; readonly message: string };

/**
 * Follows one device-flow attempt to its end: check `GET /auth/github` after each `pollAfterSeconds`
 * until GitHub says the code was approved.
 *
 * A 403 is final — a refused account or a cancelled approval is not retried. A 502 is the server
 * failing to answer, not the approval failing, so it reads `/api/auth` once: when that says this
 * browser is signed in the approval landed anyway, and when it does not the failure counts toward
 * `failures`, after which polling pauses for the person to ask again. `stop` (Cancel, a new attempt)
 * drops any answer that arrives later.
 */
export function pollSignIn({
  pollAfterSeconds,
  check,
  signedIn,
  status,
  emit,
  failures = MAX_POLL_FAILURES,
}: {
  readonly pollAfterSeconds: number;
  readonly check: () => Promise<SignInAnswer>;
  /** One `/api/auth` read: the login when this browser is signed in, null when it is not. */
  readonly signedIn: () => Promise<string | null>;
  /** The HTTP status a failed check came with, when it came with one (`RequestError`'s). */
  readonly status: (cause: Error) => number | undefined;
  readonly emit: (event: SignInEvent) => void;
  readonly failures?: number;
}) {
  let stopped = false;
  let misses = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const delay = Math.min(30, Math.max(1, pollAfterSeconds)) * 1000;

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };

  const message = (cause: Error | undefined, fallback: string) =>
    cause instanceof Error && cause.message ? cause.message : fallback;

  function later() {
    if (stopped) return;
    timer = setTimeout(() => void attempt(), delay);
  }

  async function attempt(): Promise<void> {
    let answer: SignInAnswer;

    try {
      answer = await check();
    } catch (cause) {
      if (stopped) return;

      const failure = cause instanceof Error ? cause : undefined;
      const code = failure ? status(failure) : undefined;

      // A refused account or a cancelled approval ends this attempt; nothing else does.
      if (code === 403) {
        stop();
        emit({ type: "ended", message: message(failure, "GitHub refused this sign-in.") });

        return;
      }

      // The approval may have landed while the status route could not answer: ask once.
      if (code === 502) {
        let login: string | null = null;

        try {
          login = await signedIn();
        } catch {
          login = null;
        }

        if (stopped) return;

        if (login) {
          stop();
          emit({ type: "signed-in", login });

          return;
        }
      }

      misses += 1;

      if (misses >= failures) {
        stop();
        emit({ type: "paused", message: message(failure, "Could not check GitHub sign-in.") });

        return;
      }

      later();

      return;
    }

    if (stopped) return;

    misses = 0;

    if (answer.state === "signed_in") {
      stop();
      emit({ type: "signed-in", login: answer.login ?? "" });

      return;
    }

    if (answer.state === "expired") {
      stop();
      emit({ type: "ended", message: "That code expired before it was authorized." });

      return;
    }

    later();
  }

  later();

  return { stop };
}
