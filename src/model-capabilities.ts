/**
 * What each catalog model accepts: its reasoning efforts and speeds, and how a failed model response
 * is classified for fallback. Ported from opensession (`models.ts` `modelEfforts` and
 * `openai-service-tier.ts`) so Dolly offers the same choices. Dependency-free, so the
 * web app shares it with the Worker.
 */

/** Pi's thinking levels. opensession's "none" is Pi's "off"; no catalog model offers "minimal". */
export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const OPENAI_EFFORTS: readonly Effort[] = ["off", "low", "medium", "high", "xhigh"];

/** GPT-6.2 and GPT-6.3 Astra reject reasoning effort none. */
const OPENAI_REASONING_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const ALL_EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * What Dolly knows about each OpenCode Go model it can run: Dolly's prefixed id, the name Go gives
 * it, its efforts (Pi's `getSupportedThinkingLevels`), its fallback tier and whether a turn that
 * falls back onto it keeps attached PDFs and images. The Worker registers Pi's whole catalog
 * (opencode-go-catalog.ts); the web app registers the models the account's list allows, as the
 * status endpoint reports them. Which of these an account may use is decided elsewhere.
 */
export type GoModelInfo = {
  id: string;
  name: string;
  efforts: readonly Effort[];
  /** Dolly's strength ordering, which picks the default Go model (model-defaults.ts defaultGoModel). */
  tier: number;
  /** Pi's price in USD per million tokens, for picking the cheapest model and the strongest. */
  cost: { input: number; output: number };
  /** On the Anthropic Messages or Responses API and accepts images: PDFs and images survive. */
  keepsFiles: boolean;
};

const GO_MODELS = new Map<string, GoModelInfo>();

/** Remember Go models' capabilities; later registrations of the same id replace earlier ones. */
export function registerGoModels(models: Iterable<GoModelInfo>) {
  for (const model of models) GO_MODELS.set(model.id, model);
}

/** A registered Go model, by Dolly's prefixed id. */
export const goModelInfo = (model: string) => GO_MODELS.get(model);

/** The efforts a model accepts, in order. Unknown models accept every Pi level. */
export function modelEfforts(model: string): readonly Effort[] {
  const go = GO_MODELS.get(model)?.efforts;

  if (go) return go;

  // GPT-6.3 Astra lists the same efforts as the 6.2 generation (low, medium, high, xhigh, max) and
  // refuses none, so it joins their branch rather than the permissive default below.
  if (model === "gpt-6.3-astra" || /^gpt-6\.2-(?:astra|sol)$/.test(model))
    return OPENAI_REASONING_EFFORTS;

  if (/^(?:gpt-6\.1-sol|gpt-6\.1-terra|gpt-6-sol|gpt-6-luna)$/.test(model))
    return [...OPENAI_EFFORTS, "max"];

  if (model.startsWith("gpt-5.") || model === "gpt-6-astra") return OPENAI_EFFORTS;

  if (/^claude-(?:fable|opus|sonnet|haiku)-/.test(model)) return CLAUDE_EFFORTS;

  return ALL_EFFORTS;
}

/** Keep a supported effort; otherwise High, opensession's default, or the model's first. */
export function normalizeEffort(model: string, effort?: string | null): Effort {
  const supported = modelEfforts(model);
  const kept = supported.find((level) => level === effort);

  if (kept) return kept;

  return supported.includes("high") ? "high" : (supported[0] ?? "high");
}

/**
 * Session speeds. Fast sends ChatGPT's `priority` service tier; Ultrafast sends `ultrafast`,
 * which only GPT-6.2 Astra/Sol, GPT-6 Astra and GPT-6.1 Sol serve, and only to a ChatGPT Pro
 * login ($200 or $500). Claude subscriptions have no faster tier.
 */
export const SPEEDS = ["standard", "fast", "ultrafast"] as const;

export type Speed = (typeof SPEEDS)[number];

const FAST_MODELS = new Set([
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);

/**
 * GPT-6.3 Astra is deliberately absent: OpenAI documents Fast mode for it and says it "doesn't
 * support Ultrafast mode", so an Ultrafast session on it runs Fast. Do not add it here.
 */
const ULTRAFAST_MODELS = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);

/**
 * ChatGPT plans that get Ultrafast: Pro $200 ("pro") and Pro $500 ("promax"). opensession allows
 * only "promax", but Ultrafast is confirmed working on a $200 Pro login. Pro Lite ("prolite",
 * $100) and lower plans run Ultrafast sessions at Fast.
 */
const ULTRAFAST_PLANS = new Set(["pro", "promax"]);

/** Whether a ChatGPT plan (`chatgpt_plan_type`) gets the ultrafast service tier. */
export const ultrafastPlan = (plan: string | undefined) => !!plan && ULTRAFAST_PLANS.has(plan);

/** ChatGPT models whose backend accepts the priority service tier. */
export const fastSupported = (model: string) => FAST_MODELS.has(model);

/** Models the ChatGPT backend serves on the ultrafast service tier. */
export const ultrafastSupported = (model: string) => ULTRAFAST_MODELS.has(model);

/** The speed a session actually gets on `model`; `ultrafast` says the login's plan has it. */
export function effectiveSpeed(speed: Speed | undefined, model: string, ultrafast = false): Speed {
  if (!speed || speed === "standard" || !fastSupported(model)) return "standard";

  return speed === "ultrafast" && ultrafastSupported(model) && ultrafast ? "ultrafast" : "fast";
}

const SERVICE_TIERS = {
  standard: undefined,
  fast: "priority",
  ultrafast: "ultrafast",
} as const satisfies Record<Speed, string | undefined>;

/** The `service_tier` a request carries at that speed, if any. */
export function serviceTier(speed: Speed | undefined, model: string, plan?: string) {
  return SERVICE_TIERS[effectiveSpeed(speed, model, ultrafastPlan(plan))];
}

/**
 * Fallback is the owner's choice (model-defaults.ts): a model, and the effort and speed saved
 * with it. A session or worker moves onto it only there; nothing in Dolly picks a target.
 */

/** The effort a fallback runs at when none is saved: Medium, or the nearest level below it. */
const FALLBACK_DEFAULT_EFFORT: Effort = "medium";

/**
 * The effort a fallback runs at: the one saved with it where the model accepts it, otherwise the
 * model's default, Medium or the nearest level below it. Never a higher level, and never the
 * effort the session had before it fell back.
 */
export function fallbackEffort(model: string, saved?: string | null): Effort {
  const supported = modelEfforts(model);

  const kept = supported.find((level) => level === saved);

  if (kept) return kept;

  const rank = (level: Effort) => ALL_EFFORTS.indexOf(level);
  const atOrBelow = supported.filter((level) => rank(level) <= rank(FALLBACK_DEFAULT_EFFORT));

  return atOrBelow.at(-1) ?? supported[0] ?? FALLBACK_DEFAULT_EFFORT;
}

/**
 * What a failed model response means for the session that sent it (Agent.afterResponse):
 * - `usage`: the subscription's usage limit was reached. The owner's fallback takes over, and the
 *   session returns once the provider's reset time has passed, if it gave one.
 * - `transient`: overloaded, a server error, a bare rate limit or a network failure. Pi retries it;
 *   once the retries are used up the model counts as unavailable.
 * - `other`: credentials, a bad request, a refusal. No fallback fixes it, so the run fails.
 */
export type ModelError =
  | { kind: "usage"; resetsAt?: number }
  | { kind: "transient" }
  | { kind: "other" };

/** The providers Dolly calls, as `modelProvider` names them. */
export type Provider = "openai" | "anthropic" | "opencode-go";

/**
 * Wording of an overloaded or failed service: the only thing checked before an explicit usage
 * limit, so a 429 whose body says the service is overloaded (or carries a `server_error` type)
 * stays transient even when the same body says "try again later".
 */
const SERVER_FAILURE =
  /overload|server[ _]busy|server[ _]error|internal[ _](?:server[ _])?error|service[ _]?unavailable|bad gateway|gateway time-?out|currently experiencing high demand|model is at capacity/;

/** An HTTP 5xx status (500, 502, 503, 504, 529) written beside "status", "code", "http" or "error". */
const SERVER_STATUS =
  /\b(?:status|code|http|error)\b[^\n]{0,12}\b(?:500|502|503|504|529)\b|^\s*(?:500|502|503|504|529)\b/;

/**
 * Everything else Pi retries: a network or stream failure, a bare rate limit, and the generic
 * "try again later" a provider may add. Checked after the usage limit, which often carries the
 * same "try again later" hint without being transient. The stream endings are the messages the
 * model library itself raises when a response stream stops early (grep its `dist/api` for
 * "stream ended"): "OpenAI Responses stream ended before a terminal response event",
 * "Anthropic stream ended before message_stop", "<provider> stream ended without a stop reason".
 */
const TRANSIENT =
  /temporarily unavailable|try again later|fetch failed|econnreset|econnrefused|etimedout|eai_again|enotfound|getaddrinfo|socket hang up|socket connection was closed|other side closed|network error|connection (?:error|refused|lost)|websocket (?:closed|error)|http2 request did not get a response|http\/?2 stream failed|stream was interrupted|stream ended before|ended without|stream disconnected before completion|pending stream has been canceled|unable to forward upstream|upstream[ _]request[ _]failed|upstream[ _]stream[ _]read[ _]error|upstream connect|reset before headers|request to \S+ failed, reason:|timed? ?out/;

/** A rate limit or a 429 with nothing about a subscription's usage in it. */
const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b/;

/**
 * A short-window quota: Google-shaped bodies say "Quota exceeded for quota metric 'Generate
 * requests per minute'", which the usage-limit wordings below would otherwise read as an
 * exhausted quota. It is a throttle, retried like any rate limit. Checked before those wordings
 * rather than inside them, so `quota exceeded` can't win. Only a per-minute or per-second window
 * counts: a per-day or per-month quota metric is the subscription's usage, not a throttle.
 */
const THROTTLE = /per[ _-]minute|per[ _-]second/;

/**
 * Classify a failed response's error text. Pure, so the classifier is tested on the payloads each
 * provider sends; `now` is for a reset time that is relative to it.
 *
 * Order matters. An overloaded service is transient whatever else the body says; a short-window
 * quota is a throttle, not the subscription's usage; an explicit usage-limit wording then beats
 * the generic transient wording, because a limit message often ends in "please try again later";
 * only after that does a transient reading apply, and anything left (credentials, permission, a
 * bad request, a refusal) fails the run.
 */
export function modelError(provider: Provider, errorMessage: string, now = Date.now()): ModelError {
  const s = errorMessage.toLowerCase();

  if (SERVER_FAILURE.test(s) || SERVER_STATUS.test(s)) return { kind: "transient" };

  if (THROTTLE.test(s)) return { kind: "transient" };

  if (usageLimitWording(provider, s))
    return { kind: "usage", resetsAt: resetAt(errorMessage, now) };

  return TRANSIENT.test(s) || RATE_LIMIT.test(s) ? { kind: "transient" } : { kind: "other" };
}

/**
 * Explicit usage- or subscription-limit wording: ChatGPT's `usage_limit_reached` (and its
 * subscription-sharing form), Claude's "You've hit your session limit" and out-of-credits
 * messages, and, on OpenCode Go, "rate-limited", which its usage endpoint answers once the
 * 5-hour, weekly or monthly limit is used up.
 *
 * The rest of the list is Pi's own non-retryable limit table
 * (`node_modules/@earendil-works/pi-ai/dist/utils/retry.js`,
 * `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`), which is what the model library refuses to retry:
 * `GoUsageLimitError`, `FreeUsageLimitError`, "Monthly usage limit reached", "available balance",
 * `insufficient_quota`, "out of budget", "quota exceeded", `subscription_sharing_usage_limit_exceeded`
 * and `subscription_sharing_workplace_individual_usage_limit_exceeded`. Not mirrored from that
 * table: bare "billing", which also appears in errors that are not a limit (an invalid billing
 * address), and Zhipu's code 1308, whose provider Dolly never calls.
 *
 * These wordings come from the library, its tests and provider-shaped bodies reproduced from bug
 * reports. Dolly has no captured live provider body (the tests drive the payloads by hand), so a
 * provider that rewords its limit needs its new body added here.
 */
function usageLimitWording(provider: Provider, s: string) {
  if (
    /usage[_ ]limit|gousagelimiterror|freeusagelimiterror|available balance|insufficient_quota|quota exceeded|out of budget|you(?:'|’)ve (?:hit|reached) your|you have reached your|out of (?:usage )?credits|\/usage-credits|claude (?:ai )?usage limit reached|limit (?:has been )?(?:reached|hit)[^\n]{0,80}resets?/.test(
      s,
    )
  )
    return true;

  return provider === "opencode-go" && s.includes("rate-limited");
}

/**
 * When the provider's limit resets, from the payloads it sends: `resets_in_seconds` or
 * `resets_at` (epoch seconds) in a ChatGPT error, or Claude's "resets 12:50pm (UTC)". Undefined
 * when it gives none, so the caller uses its own wait.
 */
export function resetAt(errorMessage: string, now: number): number | undefined {
  const inSeconds = /"resets_in_seconds"\s*:\s*(\d+)/.exec(errorMessage);

  if (inSeconds) return now + Number(inSeconds[1]) * 1000;

  const epoch = /"resets_at"\s*:\s*(\d{10,13})/.exec(errorMessage);

  if (epoch) return Number(epoch[1]) < 1e12 ? Number(epoch[1]) * 1000 : Number(epoch[1]);

  const claude = /resets?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(utc\)/i.exec(errorMessage);

  if (claude) {
    const hour = (Number(claude[1]) % 12) + (claude[3]?.toLowerCase() === "pm" ? 12 : 0);
    const day = new Date(now);

    const at = Date.UTC(
      day.getUTCFullYear(),
      day.getUTCMonth(),
      day.getUTCDate(),
      hour,
      Number(claude[2] ?? 0),
    );

    return at > now ? at : at + 24 * 60 * 60 * 1000;
  }

  return undefined;
}
