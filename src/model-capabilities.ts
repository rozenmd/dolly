
export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const OPENAI_EFFORTS: readonly Effort[] = ["off", "low", "medium", "high", "xhigh"];

const OPENAI_REASONING_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const ALL_EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export type GoModelInfo = {
  id: string;
  name: string;
  efforts: readonly Effort[];
                                                                                                        
  tier: number;
                                                                                                
  cost: { input: number; output: number };
                                                                                                
  keepsFiles: boolean;
};

const GO_MODELS = new Map<string, GoModelInfo>();

export function registerGoModels(models: Iterable<GoModelInfo>) {
  for (const model of models) GO_MODELS.set(model.id, model);
}

export const goModelInfo = (model: string) => GO_MODELS.get(model);

export function modelEfforts(model: string): readonly Effort[] {
  const go = GO_MODELS.get(model)?.efforts;

  if (go) return go;

  if (model === "gpt-6.3-astra" || /^gpt-6\.2-(?:astra|sol)$/.test(model))
    return OPENAI_REASONING_EFFORTS;

  if (/^(?:gpt-6\.1-sol|gpt-6\.1-terra|gpt-6-sol|gpt-6-luna)$/.test(model))
    return [...OPENAI_EFFORTS, "max"];

  if (model.startsWith("gpt-5.") || model === "gpt-6-astra") return OPENAI_EFFORTS;

  if (/^claude-(?:fable|opus|sonnet|haiku)-/.test(model)) return CLAUDE_EFFORTS;

  return ALL_EFFORTS;
}

export function normalizeEffort(model: string, effort?: string | null): Effort {
  const supported = modelEfforts(model);
  const kept = supported.find((level) => level === effort);

  if (kept) return kept;

  return supported.includes("high") ? "high" : (supported[0] ?? "high");
}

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

const ULTRAFAST_MODELS = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);

const ULTRAFAST_PLANS = new Set(["pro", "promax"]);

export const ultrafastPlan = (plan: string | undefined) => !!plan && ULTRAFAST_PLANS.has(plan);

export const fastSupported = (model: string) => FAST_MODELS.has(model);

export const ultrafastSupported = (model: string) => ULTRAFAST_MODELS.has(model);

export function effectiveSpeed(speed: Speed | undefined, model: string, ultrafast = false): Speed {
  if (!speed || speed === "standard" || !fastSupported(model)) return "standard";

  return speed === "ultrafast" && ultrafastSupported(model) && ultrafast ? "ultrafast" : "fast";
}

const SERVICE_TIERS = {
  standard: undefined,
  fast: "priority",
  ultrafast: "ultrafast",
} as const satisfies Record<Speed, string | undefined>;

export function serviceTier(speed: Speed | undefined, model: string, plan?: string) {
  return SERVICE_TIERS[effectiveSpeed(speed, model, ultrafastPlan(plan))];
}

const FALLBACK_DEFAULT_EFFORT: Effort = "medium";

export function fallbackEffort(model: string, saved?: string | null): Effort {
  const supported = modelEfforts(model);

  const kept = supported.find((level) => level === saved);

  if (kept) return kept;

  const rank = (level: Effort) => ALL_EFFORTS.indexOf(level);
  const atOrBelow = supported.filter((level) => rank(level) <= rank(FALLBACK_DEFAULT_EFFORT));

  return atOrBelow.at(-1) ?? supported[0] ?? FALLBACK_DEFAULT_EFFORT;
}

export type ModelError =
  | { kind: "usage"; resetsAt?: number }
  | { kind: "transient" }
  | { kind: "other" };

export type Provider = "openai" | "anthropic" | "opencode-go";

const SERVER_FAILURE =
  /overload|server[ _]busy|server[ _]error|internal[ _](?:server[ _])?error|service[ _]?unavailable|bad gateway|gateway time-?out|currently experiencing high demand|model is at capacity/;

const SERVER_STATUS =
  /\b(?:status|code|http|error)\b[^\n]{0,12}\b(?:500|502|503|504|529)\b|^\s*(?:500|502|503|504|529)\b/;

const TRANSIENT =
  /temporarily unavailable|try again later|fetch failed|econnreset|econnrefused|etimedout|eai_again|enotfound|getaddrinfo|socket hang up|socket connection was closed|other side closed|network error|connection (?:error|refused|lost)|websocket (?:closed|error)|http2 request did not get a response|http\/?2 stream failed|stream was interrupted|stream ended before|ended without|stream disconnected before completion|pending stream has been canceled|unable to forward upstream|upstream[ _]request[ _]failed|upstream[ _]stream[ _]read[ _]error|upstream connect|reset before headers|request to \S+ failed, reason:|timed? ?out/;

const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b/;

const THROTTLE = /per[ _-]minute|per[ _-]second/;

export function modelError(provider: Provider, errorMessage: string, now = Date.now()): ModelError {
  const s = errorMessage.toLowerCase();

  if (SERVER_FAILURE.test(s) || SERVER_STATUS.test(s)) return { kind: "transient" };

  if (THROTTLE.test(s)) return { kind: "transient" };

  if (usageLimitWording(provider, s))
    return { kind: "usage", resetsAt: resetAt(errorMessage, now) };

  return TRANSIENT.test(s) || RATE_LIMIT.test(s) ? { kind: "transient" } : { kind: "other" };
}

function usageLimitWording(provider: Provider, s: string) {
  if (
    /usage[_ ]limit|gousagelimiterror|freeusagelimiterror|available balance|insufficient_quota|quota exceeded|out of budget|you(?:'|’)ve (?:hit|reached) your|you have reached your|out of (?:usage )?credits|\/usage-credits|claude (?:ai )?usage limit reached|limit (?:has been )?(?:reached|hit)[^\n]{0,80}resets?/.test(
      s,
    )
  )
    return true;

  return provider === "opencode-go" && s.includes("rate-limited");
}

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
