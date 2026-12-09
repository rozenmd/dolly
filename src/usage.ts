import type {
  Api,
  Credential,
  Model,
  ProviderResponse,
  StreamFunction,
  StreamOptions,
} from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { CODEX_CREDENTIAL, type Credentials } from "./credentials";
import { MODEL_PROVIDERS, type ModelProvider } from "./models";

/** One rolling subscription limit, e.g. Claude's 5-hour or weekly window. */
export type UsageWindow = {
  /** Short label: 5h, 7d, Opus, … */
  label: string;
  /** 0–100. */
  usedPercent: number;
  /** Epoch milliseconds, when known. */
  resetsAt: number | null;
};

/**
 * Every subscription Dolly can report limits for. "openai-codex" is the same ChatGPT plan through
 * the Codex sign-in (codex-login.ts), which reports its windows; the connected-app sign-in does
 * not, so they are reported apart rather than mixed.
 */
export type UsageProvider = ModelProvider | "openai-codex";

export const USAGE_PROVIDERS = [...MODEL_PROVIDERS, "openai-codex"] as const;

export type ProviderUsage = {
  providerId: UsageProvider;
  windows: UsageWindow[];
  /** When these numbers were observed (live fetch or last inference response). */
  observedAt: number;
  source: "live" | "headers";
};

export type UsageReport = {
  providerId: UsageProvider;
  connected: boolean;
  usage: ProviderUsage | null;
  error?: string;
};

const key = (providerId: string) => `usage:${providerId}`;

const clamp = (value: number) => Math.min(100, Math.max(0, value));

const numeric = (value: string | undefined) => {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
};

/** Label a window by its length: 300 min → 5h, 10080 min → 7d. */
export function windowLabel(minutes: number | null, fallback: string) {
  if (!minutes || minutes <= 0) return fallback;

  if (minutes % 1440 === 0) return `${minutes / 1440}d`;

  if (minutes % 60 === 0) return `${minutes / 60}h`;

  return `${minutes}m`;
}

const anthropicLabel = (name: string) =>
  ({ "5h": "5h", "7d": "7d", five_hour: "5h", seven_day: "7d" })[name] ??
  name
    .replace(/^(7d|seven_day)_/, "")
    .replace(/_/g, " ")
    .replace(/^./, (c) => c.toUpperCase());

/**
 * Claude subscription responses carry `anthropic-ratelimit-unified-<window>-utilization` (0–1)
 * and `…-<window>-reset` (epoch seconds) headers on every inference response.
 */
export function anthropicHeaderWindows(headers: Record<string, string>): UsageWindow[] {
  const windows: UsageWindow[] = [];

  for (const [name, value] of Object.entries(headers)) {
    const match = /^anthropic-ratelimit-unified-([a-z0-9_]+)-utilization$/i.exec(name);
    const utilization = numeric(value);

    if (!match?.[1] || utilization === null) continue;
    const reset = numeric(headers[`anthropic-ratelimit-unified-${match[1]}-reset`]);
    windows.push({
      label: anthropicLabel(match[1].toLowerCase()),
      usedPercent: clamp(utilization * 100),
      resetsAt: reset === null ? null : reset * 1000,
    });
  }

  return sortWindows(windows);
}

/** Codex responses carry `x-codex-{primary,secondary}-used-percent` and window/reset headers. */
export function codexHeaderWindows(headers: Record<string, string>, now: number): UsageWindow[] {
  const windows: UsageWindow[] = [];

  for (const slot of ["primary", "secondary"] as const) {
    const used = numeric(headers[`x-codex-${slot}-used-percent`]);

    if (used === null) continue;
    const minutes = numeric(headers[`x-codex-${slot}-window-minutes`]);
    const resetAt = numeric(headers[`x-codex-${slot}-reset-at`]);
    const resetAfter = numeric(headers[`x-codex-${slot}-reset-after-seconds`]);
    windows.push({
      label: windowLabel(minutes, slot === "primary" ? "5h" : "7d"),
      usedPercent: clamp(used),
      resetsAt: resetTime(resetAt, resetAfter, now),
    });
  }

  return windows;
}

/** An absolute reset (epoch seconds) wins over a relative one (seconds from now). */
function resetTime(resetAt: number | null, resetAfter: number | null, now: number) {
  if (resetAt !== null) return resetAt * 1000;

  return resetAfter === null ? null : now + resetAfter * 1000;
}

const AnthropicWindow = Schema.Struct({
  utilization: Schema.Finite,
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

/** Windows are keyed by name; values that aren't windows (e.g. `extra_usage`) are skipped. */
export const AnthropicUsage = Schema.Record(Schema.String, Schema.Unknown);

/** GET api.anthropic.com/api/oauth/usage: `{ five_hour: { utilization: 0–100, resets_at } , … }`. */
export function anthropicUsageWindows(body: typeof AnthropicUsage.Type): UsageWindow[] {
  const windows: UsageWindow[] = [];

  for (const [name, value] of Object.entries(body)) {
    const window = Schema.decodeUnknownOption(AnthropicWindow)(value);

    if (Option.isNone(window)) continue;
    const resetsAt = Date.parse(window.value.resets_at ?? "");
    windows.push({
      label: anthropicLabel(name),
      usedPercent: clamp(window.value.utilization),
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
    });
  }

  return sortWindows(windows);
}

/**
 * The Codex backend's usage endpoint: GET chatgpt.com/backend-api/wham/usage answers
 * `{ rate_limit: { primary_window, secondary_window } }`. Only the Codex sign-in has it; a
 * connected-app token is answered with api.openai.com's own limits in ChatGPT's settings.
 */
const OptionalFinite = Schema.optional(Schema.NullOr(Schema.Finite));

const CodexWindow = Schema.Struct({
  used_percent: Schema.Finite,
  limit_window_seconds: OptionalFinite,
  reset_after_seconds: OptionalFinite,
  reset_at: OptionalFinite,
});

export const CodexUsage = Schema.Struct({
  rate_limit: Schema.Struct({
    primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
  }),
});

export function codexUsageWindows(body: typeof CodexUsage.Type, now: number): UsageWindow[] {
  const windows: UsageWindow[] = [];

  for (const slot of ["primary_window", "secondary_window"] as const) {
    const window = body.rate_limit[slot];

    if (!window) continue;
    const seconds = window.limit_window_seconds ?? null;
    const resetAt = window.reset_at ?? null;
    const resetAfter = window.reset_after_seconds ?? null;
    windows.push({
      label: windowLabel(
        seconds === null ? null : Math.round(seconds / 60),
        slot === "primary_window" ? "5h" : "7d",
      ),
      usedPercent: clamp(window.used_percent),
      resetsAt: resetTime(resetAt, resetAfter, now),
    });
  }

  return windows;
}

const AccessTokenClaims = Schema.fromJsonString(
  Schema.Struct({
    "https://api.openai.com/auth": Schema.optional(
      Schema.Struct({ chatgpt_account_id: Schema.optional(Schema.String) }),
    ),
  }),
);

/** The ChatGPT account id lives in the token's `https://api.openai.com/auth` claim. */
export function chatgptAccountId(token: string): string | null {
  const payload = token.split(".")[1];

  if (!payload) return null;
  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  let json: string;

  try {
    json = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  } catch {
    return null;
  }

  return Option.match(Schema.decodeUnknownOption(AccessTokenClaims)(json), {
    onNone: () => null,
    onSome: (claims) => claims["https://api.openai.com/auth"]?.chatgpt_account_id ?? null,
  });
}

/** OpenCode Go's gateway: every Go API and its usage endpoint live under it. */
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go";

/**
 * Go asks third-party clients to name themselves rather than send a generic SDK User-Agent
 * (opencode.ai/docs/console/go, "Where can I use it?").
 */
export const OPENCODE_GO_USER_AGENT = "dolly/1.0 (+https://github.com/rozenmd/dolly)";

const GoMeter = Schema.Struct({
  status: Schema.optional(Schema.String),
  percent: Schema.Finite,
  resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
});

/** GET /inference/go/v1/usage: one meter per limit. */
export const OpenCodeGoUsage = Schema.Struct({
  usage: Schema.Struct({
    rolling: Schema.optional(GoMeter),
    weekly: Schema.optional(GoMeter),
    monthly: Schema.optional(GoMeter),
  }),
});

/** Go's meters as windows: `rolling` is the 5-hour limit, then the weekly and monthly ones. */
export function openCodeGoUsageWindows(body: typeof OpenCodeGoUsage.Type): UsageWindow[] {
  const meters = [
    ["5h", body.usage.rolling],
    ["7d", body.usage.weekly],
    ["Monthly", body.usage.monthly],
  ] as const;

  return meters.flatMap(([label, meter]) => {
    if (!meter) return [];
    const resetsAt = Date.parse(meter.resetsAt ?? "");

    return [
      {
        label,
        usedPercent: clamp(meter.percent),
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      },
    ];
  });
}

/** Why Go refused a key: 401 for an invalid key, 403 (EntitlementError) for one Go doesn't cover. */
export class OpenCodeGoUsageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const GoError = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});

/** Read Go's usage meters with `key`. Free: it is not an inference request. */
export async function fetchOpenCodeGoUsage(key: string, signal?: AbortSignal) {
  const response = await fetch(`${OPENCODE_GO_BASE_URL}/v1/usage`, {
    headers: { authorization: `Bearer ${key}`, "user-agent": OPENCODE_GO_USER_AGENT },
    redirect: "manual",
    signal: signal ?? AbortSignal.timeout(10_000),
  });

  const text = await response.text();

  if (!response.ok) {
    const reason = Option.getOrUndefined(
      Schema.decodeUnknownOption(Schema.fromJsonString(GoError))(text),
    )?.error.message;

    throw new OpenCodeGoUsageError(
      response.status,
      `OpenCode Go usage returned HTTP ${response.status}${reason ? `: ${reason}` : ""}`,
    );
  }

  return openCodeGoUsageWindows(
    Schema.decodeUnknownSync(Schema.fromJsonString(OpenCodeGoUsage))(text),
  );
}

/** Shortest windows first, so 5h precedes 7d and model-specific weekly limits come last. */
function sortWindows(windows: UsageWindow[]) {
  const rank = (label: string) =>
    Match.value(label).pipe(
      Match.when("5h", () => 0),
      Match.when("7d", () => 1),
      Match.orElse(() => 2),
    );

  return windows.sort((a, b) => rank(a.label) - rank(b.label));
}

/**
 * Remember limits reported on a real inference response; costs no extra requests. Claude reports
 * them on every response; Codex reports them on the Codex backend, which is the only route that
 * tells Dolly what a ChatGPT plan has left. The connected-app sign-in reports nothing: ChatGPT
 * enforces its limit in ChatGPT's settings.
 */
export async function recordUsageHeaders(
  storage: DurableObjectStorage,
  providerId: ProviderUsage["providerId"],
  headers: Record<string, string>,
  now = Date.now(),
) {
  if (providerId !== "anthropic" && providerId !== "openai-codex") return;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

  const windows =
    providerId === "anthropic" ? anthropicHeaderWindows(lower) : codexHeaderWindows(lower, now);

  if (windows.length === 0) return;

  const usage: ProviderUsage = {
    providerId,
    windows,
    observedAt: now,
    source: "headers",
  };

  await storage.put(key(providerId), usage);
}

async function fetchAnthropicUsage(token: string): Promise<UsageWindow[]> {
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) throw new Error(`Anthropic usage returned HTTP ${response.status}`);

  return anthropicUsageWindows(
    Schema.decodeUnknownSync(Schema.fromJsonString(AnthropicUsage))(await response.text()),
  );
}

/**
 * The Codex sign-in's live limits: GET chatgpt.com/backend-api/wham/usage, free of charge and
 * answered with the plan's rolling windows. `accountId` is the credential's saved ChatGPT account,
 * or the access token's claim for a credential stored before Dolly saved it.
 */
async function fetchCodexUsage(
  token: string,
  accountId: string | null,
  now: number,
): Promise<UsageWindow[]> {
  const headers = new Headers({ authorization: `Bearer ${token}` });

  const account = accountId ?? chatgptAccountId(token);

  if (account) headers.set("chatgpt-account-id", account);

  const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) throw new Error(`ChatGPT usage returned HTTP ${response.status}`);

  return codexUsageWindows(
    Schema.decodeUnknownSync(Schema.fromJsonString(CodexUsage))(await response.text()),
    now,
  );
}

/** The Codex credential's saved ChatGPT account, when it has one. */
const SavedAccount = Schema.Struct({ accountId: Schema.optional(Schema.String) });

const codexAccountId = (credential: Credential) =>
  Option.flatMap(Schema.decodeUnknownOption(SavedAccount)(credential), (saved) =>
    Option.fromUndefinedOr(saved.accountId),
  ).pipe(Option.getOrNull);

/**
 * Current subscription limits per provider. With `refresh`, query each provider's usage
 * endpoint; otherwise (or when that fails, e.g. a setup token without the profile scope)
 * report the limits last seen on an inference response.
 */
export async function usageReport(
  credentials: Credentials,
  { refresh }: { refresh: boolean },
): Promise<UsageReport[]> {
  const reports: UsageReport[] = [];

  for (const providerId of USAGE_PROVIDERS) {
    const credential = Option.getOrUndefined(await Effect.runPromise(credentials.get(providerId)));

    if (!credential) {
      // The Codex sign-in's row exists only while it is connected, so an account that never
      // connected it sees the usage report it saw before.
      if (providerId !== CODEX_CREDENTIAL)
        reports.push({ providerId, connected: false, usage: null });

      continue;
    }

    const stored = (await credentials.storage.get<ProviderUsage>(key(providerId))) ?? null;
    const now = Date.now();

    const token =
      credential.type === "oauth"
        ? credential.expires > now
          ? credential.access
          : null
        : (credential.key ?? null);

    // ChatGPT has no usage endpoint for connected apps; its limits live in ChatGPT's settings.
    // The Codex sign-in does, so its row reports live windows instead of the last ones seen.
    if (!refresh || !token || providerId === "openai") {
      reports.push({ providerId, connected: true, usage: stored });
      continue;
    }

    try {
      const windows = await Match.value(providerId).pipe(
        Match.when("anthropic", () => fetchAnthropicUsage(token)),
        Match.when("openai-codex", () => fetchCodexUsage(token, codexAccountId(credential), now)),
        Match.orElse(() => fetchOpenCodeGoUsage(token)),
      );

      if (windows.length === 0) throw new Error("No usage limits reported");
      const usage: ProviderUsage = { providerId, windows, observedAt: now, source: "live" };

      // The owner may have replaced or removed the credential while the request was out: then
      // these numbers belong to the old one and are dropped, keeping whatever the new one stored.
      const kept = await Effect.runPromise(
        credentials.locked(
          Effect.gen(function* () {
            const current = Option.getOrUndefined(yield* credentials.get(providerId));

            const same =
              current?.type === "oauth" ? current.access === token : current?.key === token;

            if (same) yield* Effect.promise(() => credentials.storage.put(key(providerId), usage));

            return { same, connected: current !== undefined };
          }),
        ),
      );

      reports.push(
        kept.same
          ? { providerId, connected: true, usage }
          : {
              providerId,
              connected: kept.connected,
              usage: kept.connected
                ? ((await credentials.storage.get<ProviderUsage>(key(providerId))) ?? null)
                : null,
            },
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Usage request failed";
      reports.push({
        providerId,
        connected: true,
        usage: stored,
        error: message.replaceAll(token, "[redacted]").slice(0, 256),
      });
    }
  }

  return reports;
}

/** Keep limits read elsewhere (a key check) as the provider's latest report. */
export async function rememberUsage(storage: DurableObjectStorage, usage: ProviderUsage) {
  await storage.put(key(usage.providerId), usage);
}

export async function forgetUsage(storage: DurableObjectStorage, providerId: string) {
  await storage.delete(key(providerId));
}

/** Wrap a Pi stream function so every provider response reports its limit headers. */
export function observeUsage<TApi extends Api, TOptions extends StreamOptions>(
  fn: StreamFunction<TApi, TOptions>,
  onHeaders: (headers: Record<string, string>) => void,
): StreamFunction<TApi, TOptions> {
  return (model, context, options) => {
    const observed = Object.assign({}, options, {
      onResponse: async (response: ProviderResponse, responseModel: Model<Api>) => {
        try {
          onHeaders(response.headers);
        } catch {
          // Usage is informational; never fail inference because of it.
        }

        await options?.onResponse?.(response, responseModel);
      },
    });

    return fn(model, context, observed);
  };
}
