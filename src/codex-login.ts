import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { flow } from "effect/Function";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type {
  Api,
  Model,
  OAuthCredential,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
} from "@earendil-works/pi-ai";
import type { OpenAIResponsesOptions } from "@earendil-works/pi-ai/api/openai-responses";
import {
  stream as codexStream,
  streamSimple as codexStreamSimple,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import { exceptionDetails } from "./diagnostics";
import { Account } from "./credentials";
import { attempt, OperationError } from "./operations";
import { chatgptAccountId } from "./usage";

/**
 * The Codex sign-in: the ChatGPT-plan client the Codex CLI uses, signing in with a device code.
 * Dolly's other sign-in (chatgpt-login.ts) registers it as a connected app instead; this one is
 * the route the Codex CLI itself uses, so its requests go to the Codex backend at
 * chatgpt.com/backend-api rather than to api.openai.com.
 *
 * A hosted Worker has no loopback listener, so the browser flow the Codex CLI offers (a redirect
 * to localhost:1455) cannot complete here: the device code is the flow that works from any browser,
 * and it was Dolly's flow before the connected-app sign-in replaced it (commit ce6bec9).
 */
export const PROVIDER = "openai-codex";

/** The Codex CLI's public client. It is not a secret: the same ID is in the public CLI. */
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const AUTH = "https://auth.openai.com";
const DEVICE_VERIFICATION = `${AUTH}/codex/device`;
const LOGIN_KEY = "login:codex";
const LOGIN_TTL_MS = 15 * 60 * 1000;

const DeviceResponse = Schema.Struct({
  device_auth_id: Schema.NonEmptyString,
  user_code: Schema.NonEmptyString,
  interval: Schema.Union([Schema.Finite, Schema.NumberFromString]).check(
    Schema.isBetween({ minimum: 0, maximum: 900 }),
  ),
});

const Device = Schema.Struct({
  ...DeviceResponse.fields,
  expiresAt: Schema.Finite,
  nextPollAt: Schema.Finite,
});

export type Device = typeof Device.Type;

const Authorization = Schema.Struct({
  authorization_code: Schema.NonEmptyString,
  code_verifier: Schema.NonEmptyString,
});

const Tokens = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.Finite.check(Schema.isGreaterThan(0)),
  id_token: Schema.optional(Schema.String),
});

type Tokens = typeof Tokens.Type;

const OAuthFailure = Schema.Struct({
  error: Schema.Union([Schema.String, Schema.Struct({ code: Schema.String })]),
});

export type LoginStatus =
  | { readonly state: "connected" | "not_connected" | "expired" }
  /** ChatGPT answered the device grant and refused it; the code is dropped, the reason is shown. */
  | { readonly state: "refused"; readonly reason: string }
  | {
      readonly state: "awaiting_code";
      readonly verificationUri: string;
      readonly userCode: string;
      readonly expiresAt: number;
      readonly pollAfterSeconds: number;
    };

type DevicePoll =
  | { readonly kind: "pending" | "slow_down" }
  | { readonly kind: "authorized"; readonly authorization: typeof Authorization.Type };

/** A Codex credential: Pi's OAuth token fields, plus the ChatGPT account its plan belongs to. */
export type CodexCredential = OAuthCredential & {
  readonly signIn?: "codex";
  readonly accountId?: string;
};

export class CodexProtocol extends Context.Service<
  CodexProtocol,
  {
    start: Effect.Effect<typeof DeviceResponse.Type, OperationError>;
    poll(device: Device): Effect.Effect<DevicePoll, OperationError>;
    exchange(
      authorization: typeof Authorization.Type,
    ): Effect.Effect<typeof Tokens.Type, OperationError>;
    refresh(refreshToken: string): Effect.Effect<typeof Tokens.Type, OperationError>;
  }
>()("dolly/CodexProtocol") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const http = HttpClient.withScope(yield* HttpClient.HttpClient);

      const bounded = <A>(effect: Effect.Effect<A, OperationError, Scope.Scope>) =>
        effect.pipe(
          Effect.scoped,
          Effect.timeout("15 seconds"),
          Effect.mapError((cause) =>
            cause instanceof OperationError
              ? cause
              : new OperationError({
                  operation: "codex.request",
                  message: "Codex request timed out",
                  details: exceptionDetails(cause),
                }),
          ),
        );

      const post = Effect.fn("CodexProtocol.post")(function* (
        path: string,
        body: string,
        contentType = "application/json",
      ) {
        return yield* http
          .execute(
            HttpClientRequest.post(`${AUTH}${path}`).pipe(
              HttpClientRequest.bodyText(body, contentType),
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new OperationError({
                  operation: path,
                  message: "Codex request failed",
                  details: exceptionDetails(cause),
                }),
            ),
          );
      });

      const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, operation: string) =>
        flow(
          Schema.decodeUnknownEffect(schema),
          Effect.mapError(
            () =>
              new OperationError({
                operation,
                message: "Invalid Codex response",
                details: "Response values omitted because they can contain credentials",
              }),
          ),
        );

      const checked = Effect.fn("CodexProtocol.checked")(function* (
        path: string,
        body: string,
        contentType?: string,
      ) {
        const response = yield* post(path, body, contentType);

        if (response.status < 200 || response.status >= 300)
          return yield* new OperationError({
            operation: path,
            message: `Codex returned HTTP ${response.status}`,
            details: { status: response.status },
          });

        return yield* response.json.pipe(
          Effect.mapError(
            () =>
              new OperationError({
                operation: path,
                message: "Codex returned invalid JSON",
                details: { status: response.status },
              }),
          ),
        );
      }, bounded);

      return CodexProtocol.of({
        start: checked(
          "/api/accounts/deviceauth/usercode",
          JSON.stringify({ client_id: CLIENT_ID }),
        ).pipe(Effect.flatMap(decode(DeviceResponse, "device.start"))),
        poll: Effect.fn("CodexProtocol.poll")(function* (
          device,
        ): Effect.fn.Return<DevicePoll, OperationError, Scope.Scope> {
          const response = yield* post(
            "/api/accounts/deviceauth/token",
            JSON.stringify({ device_auth_id: device.device_auth_id, user_code: device.user_code }),
          );

          const body = yield* response.json.pipe(Effect.catch(() => Effect.succeed(null)));

          if (response.status >= 200 && response.status < 300)
            return {
              kind: "authorized",
              authorization: yield* decode(Authorization, "device.poll")(body),
            };
          const failure = Schema.decodeUnknownOption(OAuthFailure)(body);

          const code = Option.map(failure, ({ error }) =>
            Predicate.isString(error) ? error : error.code,
          );

          if (Option.getOrUndefined(code) === "slow_down") return { kind: "slow_down" };

          if (
            response.status === 403 ||
            response.status === 404 ||
            Option.getOrUndefined(code) === "deviceauth_authorization_pending"
          )
            return { kind: "pending" };

          return yield* new OperationError({
            operation: "device.poll",
            message: `ChatGPT did not approve this sign-in${Option.match(code, {
              onNone: () => "",
              onSome: (reason) => ` (${reason})`,
            })}. Start again for a new code.`,
            details: { status: response.status },
          });
        }, bounded),
        exchange: Effect.fn("CodexProtocol.exchange")((authorization) =>
          checked(
            "/oauth/token",
            new URLSearchParams({
              grant_type: "authorization_code",
              client_id: CLIENT_ID,
              code: authorization.authorization_code,
              code_verifier: authorization.code_verifier,
              redirect_uri: `${AUTH}/deviceauth/callback`,
            }).toString(),
            "application/x-www-form-urlencoded",
          ).pipe(Effect.flatMap(decode(Tokens, "token.exchange"))),
        ),
        refresh: Effect.fn("CodexProtocol.refresh")((refreshToken) =>
          checked(
            "/oauth/token",
            new URLSearchParams({
              grant_type: "refresh_token",
              client_id: CLIENT_ID,
              refresh_token: refreshToken,
            }).toString(),
            "application/x-www-form-urlencoded",
          ).pipe(Effect.flatMap(decode(Tokens, "token.refresh"))),
        ),
      });
    }),
  ).pipe(
    Layer.provide(FetchHttpClient.layer),
    // A Reference's default is cached. Resolve the host fetch at call time instead.
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
    ),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
}

function awaiting(device: Device, now: number): LoginStatus {
  return {
    state: "awaiting_code",
    verificationUri: DEVICE_VERIFICATION,
    userCode: device.user_code,
    expiresAt: device.expiresAt,
    pollAfterSeconds: Math.max(1, Math.ceil((device.nextPollAt - now) / 1000)),
  };
}

const readDevice = Effect.fn("CodexLogin.readDevice")(function* (storage: DurableObjectStorage) {
  const raw = yield* attempt("login.read", () => storage.get(LOGIN_KEY));

  if (raw === undefined) return Option.none<Device>();

  return yield* Schema.decodeUnknownEffect(Device)(raw).pipe(
    Effect.map(Option.some),
    Effect.mapError(
      () =>
        new OperationError({
          operation: "login.read",
          message: "Invalid stored device grant",
          details: "Start a new login",
        }),
    ),
  );
});

/**
 * The account id the Codex backend routes on: the `chatgpt_account_id` claim, which the id token
 * carries as well as the access token. Read at sign-in so usage requests need not parse a token.
 */
const accountIdOf = (tokens: Tokens) =>
  (tokens.id_token ? chatgptAccountId(tokens.id_token) : null) ??
  chatgptAccountId(tokens.access_token);

const toCredential = (tokens: Tokens, now: number): CodexCredential => {
  const accountId = accountIdOf(tokens);

  const credential: CodexCredential = {
    type: "oauth",
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expires: now + tokens.expires_in * 1000,
    signIn: "codex",
  };

  return accountId === null ? credential : { ...credential, accountId };
};

export const startLogin = Effect.gen(function* () {
  const account = yield* Account;
  const protocol = yield* CodexProtocol;

  return yield* account.locked(
    Effect.gen(function* (): Effect.fn.Return<LoginStatus, OperationError> {
      if (Option.isSome(yield* account.get(PROVIDER))) return { state: "connected" };
      const now = yield* Clock.currentTimeMillis;
      const existing = yield* readDevice(account.storage);

      if (Option.isSome(existing) && existing.value.expiresAt > now)
        return awaiting(existing.value, now);
      const parsed = yield* protocol.start;
      const startedAt = yield* Clock.currentTimeMillis;

      const device = {
        ...parsed,
        expiresAt: startedAt + LOGIN_TTL_MS,
        nextPollAt: startedAt + Math.max(1, parsed.interval) * 1000,
      };

      yield* attempt("login.write", () => account.storage.put(LOGIN_KEY, device));

      return awaiting(device, startedAt);
    }),
  );
});

export const loginStatus = Effect.gen(function* () {
  const account = yield* Account;

  return yield* account.locked(
    Effect.gen(function* (): Effect.fn.Return<LoginStatus, OperationError> {
      if (Option.isSome(yield* account.get(PROVIDER))) return { state: "connected" };
      const stored = yield* readDevice(account.storage);

      if (Option.isNone(stored)) return { state: "not_connected" };

      const now = yield* Clock.currentTimeMillis;

      if (stored.value.expiresAt <= now) {
        yield* attempt("login.delete", () => account.storage.delete(LOGIN_KEY));

        return { state: "expired" };
      }

      return awaiting(stored.value, now);
    }),
  );
});

/** One poll of the device grant: what ChatGPT answered, and the subscription once approved. */
export const pollLogin = Effect.gen(function* () {
  const account = yield* Account;
  const protocol = yield* CodexProtocol;

  return yield* account.locked(
    Effect.gen(function* (): Effect.fn.Return<LoginStatus, OperationError> {
      if (Option.isSome(yield* account.get(PROVIDER))) return { state: "connected" };
      const stored = yield* readDevice(account.storage);

      if (Option.isNone(stored)) return { state: "not_connected" };

      const device = stored.value;
      const now = yield* Clock.currentTimeMillis;

      if (device.expiresAt <= now) {
        yield* attempt("login.delete", () => account.storage.delete(LOGIN_KEY));

        return { state: "expired" };
      }

      if (now < device.nextPollAt) return awaiting(device, now);
      const next = { ...device, nextPollAt: now + Math.max(1, device.interval) * 1000 };

      yield* attempt("login.write", () => account.storage.put(LOGIN_KEY, next));

      // A refusal is final, not worth retrying: drop the code so the page starts over, and hand the
      // route the reason (the message names the OAuth code, never a token or the user's code).
      const polled = yield* protocol.poll(device).pipe(
        Effect.map((polled) => ({ refused: false as const, polled })),
        Effect.catchTag("OperationError", (error) =>
          error.operation === "device.poll"
            ? Effect.andThen(
                attempt("login.delete", () => account.storage.delete(LOGIN_KEY)),
                Effect.succeed({ refused: true as const, reason: error.message }),
              )
            : Effect.fail(error),
        ),
      );

      if (polled.refused) return { state: "refused", reason: polled.reason };
      const result = polled.polled;

      if (result.kind === "authorized") {
        const tokens = yield* protocol.exchange(result.authorization);
        const connectedAt = yield* Clock.currentTimeMillis;

        // Do not interrupt between a rotating-token exchange and its local persistence.
        yield* account.put(PROVIDER, toCredential(tokens, connectedAt));
        yield* attempt("login.delete", () => account.storage.delete(LOGIN_KEY));

        return { state: "connected" };
      }

      if (result.kind === "slow_down") {
        const after = yield* Clock.currentTimeMillis;

        const slowed = {
          ...device,
          interval: device.interval + 5,
          nextPollAt: after + (device.interval + 5) * 1000,
        };

        yield* attempt("login.write", () => account.storage.put(LOGIN_KEY, slowed));

        return awaiting(slowed, after);
      }

      return awaiting(next, yield* Clock.currentTimeMillis);
    }).pipe(Effect.uninterruptible),
  );
});

export const logout = Effect.gen(function* () {
  const account = yield* Account;

  return yield* account.locked(
    Effect.gen(function* (): Effect.fn.Return<LoginStatus, OperationError> {
      yield* attempt("login.delete", () => account.storage.delete(LOGIN_KEY));
      yield* account.remove(PROVIDER);

      return { state: "not_connected" };
    }),
  );
});

/** The account a stored credential was signed in with; a refresh response may omit it. */
const SavedAccount = Schema.Struct({ accountId: Schema.optional(Schema.String) });

/** Pi's refresh hook for the Codex credential. Pi already holds the credential lock here. */
export const refreshCredential = (credential: OAuthCredential) =>
  Effect.gen(function* () {
    const protocol = yield* CodexProtocol;
    const tokens = yield* protocol.refresh(credential.refresh);
    const next = toCredential(tokens, yield* Clock.currentTimeMillis);

    if (next.accountId !== undefined) return next;

    const saved = Option.flatMap(Schema.decodeUnknownOption(SavedAccount)(credential), (previous) =>
      Option.fromUndefinedOr(previous.accountId),
    );

    return Option.match(saved, {
      onNone: () => next,
      onSome: (accountId) => ({ ...next, accountId }),
    });
  });

/** The Codex backend. Its adapter appends `/codex/responses`, the endpoint the CLI calls. */
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

/**
 * Requests say who they come from. The backend reads `originator`; Pi's adapter defaults it (and
 * the `User-Agent`) to Pi, which would attribute Dolly's traffic to another client. Dolly names
 * itself instead.
 */
export const ORIGINATOR = "dolly";
export const USER_AGENT = "dolly/1.0 (+https://github.com/rozenmd/dolly)";

/**
 * A refusal instead of an API answer. OpenAI has answered Codex requests that come from a
 * Cloudflare Worker this way — an HTML page, or plain text such as "error code: 1020" (README
 * before commit ce6bec9: "OpenAI can reject Worker-originated Codex requests with HTML edge-block
 * responses"). Without this the adapter reports the whole page as the error; name the likely cause
 * instead.
 */
export const blockedMessage = (status: number, kind: "HTML" | "text") =>
  `Codex returned HTTP ${status} ${kind} instead of a model response. This may be an upstream edge block: OpenAI has rejected Codex requests that come from a Cloudflare Worker. Sign in with ChatGPT (the connected-app sign-in) is the other route onto the plan, and it is unaffected.`;

const htmlPage = (contentType: string | null, body: string) =>
  (contentType ?? "").toLowerCase().includes("text/html") ||
  /^\s*<(?:!doctype|html)/i.test(body.slice(0, 256));

/** An API answer is JSON; anything else on a 403 is an edge refusing the request. */
const apiAnswer = (contentType: string | null, body: string) =>
  (contentType ?? "").toLowerCase().includes("application/json") ||
  /^\s*[{[]/.test(body.slice(0, 256));

/**
 * The adapter's `fetch`, with a refusal page turned into an error that says what happened. Other
 * failures pass through, so the adapter still reads its own JSON error bodies (usage limits and
 * their reset times).
 */
export const codexFetch =
  (fetcher: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init)) =>
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetcher(input, init);

    if (response.ok) return response;
    const body = await response.clone().text();
    const type = response.headers.get("content-type");

    // A refusal page or an edge's plain-text error; a JSON body is the API answering with a limit.
    if (response.status === 403 ? apiAnswer(type, body) : !htmlPage(type, body)) return response;

    throw new Error(blockedMessage(response.status, htmlPage(type, body) ? "HTML" : "text"));
  };

/** The same model, addressed to the Codex backend. Pi's adapters differ only in the API they tag. */
export const codexModel = (model: Model<Api>): Model<"openai-codex-responses"> => ({
  ...model,
  api: "openai-codex-responses",
  baseUrl: CODEX_BASE_URL,
  headers: { ...model.headers, originator: ORIGINATOR },
});

/**
 * Request options for the Codex backend: Dolly's identity, SSE, and the refusal check. A requested
 * `toolChoice` is dropped on purpose: Codex's adapter accepts only auto/none/required, and Dolly
 * never sets one.
 */
export const codexOptions = (
  options: (StreamOptions & { toolChoice?: unknown }) | undefined,
): StreamOptions => {
  const { toolChoice: dropped, ...rest } = options ?? {};

  void dropped;

  return {
    ...rest,
    // A Worker has no WebSocket upgrade path worth relying on; the CLI's SSE endpoint is enough.
    transport: "sse",
    fetch: codexFetch(options?.fetch),
    identity: { ...options?.identity, userAgent: { custom: USER_AGENT } },
    headers: { ...options?.headers, originator: ORIGINATOR },
  };
};

/**
 * Pi's Codex adapter, with the same signature as the OpenAI Responses one it replaces, so the
 * provider can pick either per request without changing a model's API entry.
 */
export const codexStreamCall: StreamFunction<"openai-responses", OpenAIResponsesOptions> = (
  model,
  context,
  options,
) => codexStream(codexModel(model), context, codexOptions(options));

export const codexStreamSimpleCall: StreamFunction<"openai-responses", SimpleStreamOptions> = (
  model,
  context,
  options,
) => codexStreamSimple(codexModel(model), context, codexOptions(options));
