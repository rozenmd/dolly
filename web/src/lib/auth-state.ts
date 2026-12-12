import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AuthDevice } from "../../../src/auth-contract";

type Listener<T> = (value: T) => void;

const buildListeners = new Set<Listener<string>>();
const signedOutListeners = new Set<Listener<null>>();

export function buildId(build: string | null | undefined) {
  const id = build?.trim();

  return id && id !== "unknown" ? id : undefined;
}

export type BuildStore = {
  readonly read: () => readonly string[];
  readonly write: (ids: readonly string[]) => void;
};

const buildStoreKey = "dolly.builds.v1";
const StoredBuilds = Schema.fromJsonString(Schema.Array(Schema.String));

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
      } catch {}
    },
  };
}

export function buildWatch(store: BuildStore = sessionBuilds()) {
  let seen = store.read();

  return {
    see(build: string | null | undefined) {
      const id = buildId(build);

      if (!id || seen.includes(id)) return false;

      if (seen.length === 0) {
        seen = [id];
        store.write(seen);

        return false;
      }

      seen = seen.concat(id);
      store.write(seen);

      return true;
    },
    running() {
      return seen[0];
    },
  };
}

const builds = buildWatch();

export function reportBuild(build: string | null | undefined) {
  const id = buildId(build);

  if (!id || !builds.see(id)) return;

  for (const listener of buildListeners) listener(id);
}

export function runningBuild() {
  return builds.running();
}

export function onBuildChanged(listener: Listener<string>) {
  buildListeners.add(listener);

  return () => void buildListeners.delete(listener);
}

export function reportSignedOut() {
  for (const listener of signedOutListeners) listener(null);
}

export function onSignedOut(listener: Listener<null>) {
  signedOutListeners.add(listener);

  return () => void signedOutListeners.delete(listener);
}

export type AuthNotice = "build" | "signed-out" | null;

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

export type DevicesView =
  | { readonly kind: "unsupported" }
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | {
      readonly kind: "ready";
      readonly rows: readonly DeviceRow[];
      readonly confirming: boolean;
      readonly everywhereFailed: boolean;
    };

export type DeviceRow = {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly current: boolean;
  readonly state: "idle" | "pending" | "failed";
};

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

  if (loading) return { kind: "loading" };

  return {
    kind: "ready",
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

export function deviceLabel(label: string) {
  const trimmed = label.trim();

  return trimmed === "" ? "Unknown device" : trimmed;
}

export function deviceDetail(device: AuthDevice, now: number) {
  return [
    `Signed in ${signedInText(device.createdAt)}`,
    lastUsedText(device.lastUsedAt, now),
    countryName(device.country),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function signedInText(createdAt: number) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(createdAt);
}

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

export function countryName(code: string | null) {
  if (!code) return "";

  const region = code.toUpperCase();

  if (!/^[A-Z]{2}$/.test(region)) return region;

  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(region);

    return name && name !== "Unknown Region" ? name : region;
  } catch {
    return region;
  }
}

export const MAX_POLL_FAILURES = 5;

export type SignInAnswer = {
  readonly state: "awaiting_code" | "expired" | "signed_in";
  readonly login?: string;
};

export type SignInEvent =
  | { readonly type: "signed-in"; readonly login: string }
  | { readonly type: "ended"; readonly message: string }
  | { readonly type: "paused"; readonly message: string };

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
  readonly signedIn: () => Promise<string | null>;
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

      if (code === 403) {
        stop();
        emit({ type: "ended", message: message(failure, "GitHub refused this sign-in.") });

        return;
      }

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
