import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { WorkspaceRequest } from "./workspace";
import { rpc } from "./operations";
import { githubRoutes, githubSetupRoutes } from "./github-routes";
import { slackRoutes } from "./slack-routes";
import { mcpRoutes } from "./mcp-routes";
import { automationRoutes } from "./automation-routes";
import { projectsRoutes } from "./projects-routes";
import { accessFailure, authorizeAccess } from "./access";
import {
  RENEWAL_COOKIE,
  accessCookieHeader,
  clearedCookieHeaders,
  cookieValue,
  renewalCookieHeader,
} from "./auth-cookie";
import { resolveSignIn, sameOrigin } from "./auth-request";
import { authRoutes, deviceLabel, requestCountry } from "./auth-routes";
import { BUILD } from "./build";
import {
  BUILD_HEADER,
  DEV_SEED_HEADER,
  SIGNED_OUT_ELSEWHERE,
  SID,
  SID_HEADER,
} from "./auth-contract";
import { checkSocketHost, socketHostName, type UpgradeAnswer } from "./socket-sign-in";
import { DEV_GITHUB_APP, devSignedIn } from "./dev-seed";
import { AgentApi } from "./api";
import {
  SESSION_NOT_HOME,
  agentFor,
  homeRecorded,
  routedStream,
  sessionHasHome,
} from "./session-home";
import { SESSION_OBJECT_PARENTS_MAX, SessionObjectsSettingBody } from "./session-remote";
import { ChildRequest, DefaultModelSetting, NewSession, SessionSettings } from "./models";
import { OperationError } from "./operations";
import { exceptionDetails } from "./diagnostics";
import { AnthropicSetup, AnthropicProbe } from "./anthropic";
import { OpenCodeGoSetup, OpenCodeGoProbe } from "./opencode-go";
import { ClaudeTransportSetting } from "./claude-code";
import { STORAGE_NAME_MAX, type StorageAsk } from "./storage-report";
import { LoginCallback } from "./chatgpt-login";
import type { Env } from "./env";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PromptDocument,
  base64Size,
} from "./documents";
import { MAX_FILES, PromptFile } from "./files";
import { PromptImage, MAX_IMAGES, MAX_PROMPT_BYTES } from "./images";
import { SessionRename, SessionScope, SessionUpdate } from "./session-contracts";
import { listMiss, listValidators } from "./session-list-validators";
import { CHIEF_NAME_MAX, ChiefSetting } from "./chief";
import { PREFERENCES_RULE, PreferencesChange } from "./preferences";
import { HISTORY_PAGE_LIMIT } from "./transcript-window";

const CHIEF_NAME_RULE = `Expected a name of 1 to ${CHIEF_NAME_MAX} characters without control characters`;

export { Agent } from "./agent";

export { Auth } from "./auth";

export { Projects } from "./projects";

export { TranscriptSearch } from "./transcript-search";

export { Sandbox } from "./sandbox";

export { PreviewOutbound } from "./preview";

export { PreviewSocketIngress } from "./preview-socket";

export { ClaudeCode, ClaudeCodeOutbound } from "./claude-code";

class InvalidInput extends Schema.TaggedError<InvalidInput>()("InvalidInput", {
  message: Schema.String,
}) {}

const Message = Schema.Struct({
  content: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(32_768)),
  requestId: Schema.String.check(Schema.isUUID()),
});

/** Text may be empty when files are attached: the attachments are the message. */
const PromptMessage = Schema.Struct({
  content: Schema.Trim.check(Schema.isMaxLength(32_768)),
  requestId: Message.fields.requestId,
  images: Schema.optional(Schema.Array(PromptImage).check(Schema.isMaxLength(MAX_IMAGES))),
  /** PDFs, sent to the model as the files themselves. */
  documents: Schema.optional(Schema.Array(PromptDocument).check(Schema.isMaxLength(MAX_DOCUMENTS))),
  /** Any other file: written into the sandbox, never sent to the model (files.ts). */
  files: Schema.optional(Schema.Array(PromptFile).check(Schema.isMaxLength(MAX_FILES))),
  /**
   * Ignored: the owner's message always steers a working run, never queues. Older web apps still
   * send it, and one set to queue (false) must not hold the message back.
   */
  steer: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter((message) =>
    message.content.length > 0 ||
    (message.images?.length ?? 0) > 0 ||
    (message.documents?.length ?? 0) > 0 ||
    (message.files?.length ?? 0) > 0
      ? undefined
      : "Expected content or at least one attachment",
  ),
  // One request carries them all: within the providers' request and page limits, and the body
  // limit of this route and of the RPC that hands them to the Agent.
  Schema.makeFilter((message) =>
    [...(message.images ?? []), ...(message.documents ?? []), ...(message.files ?? [])].reduce(
      (sum, item) => sum + base64Size(item.data),
      0,
    ) <= MAX_ATTACHMENT_BYTES
      ? undefined
      : "Attachments must total at most 20 MB",
  ),
  Schema.makeFilter((message) =>
    (message.documents ?? []).reduce((sum, document) => sum + document.pages, 0) <=
    MAX_DOCUMENT_PAGES
      ? undefined
      : "PDFs must total at most 100 pages",
  ),
);

/** Hono owns HTTP; Effect programs run once at the request boundary. */
function handle(
  c: Context<{ Bindings: Env }>,
  program: Effect.Effect<Response, OperationError | InvalidInput, AgentApi>,
) {
  const layer = AgentApi.layer(c.env);

  return Effect.runPromise(
    program.pipe(
      Effect.provide(layer),
      Effect.catchTag("InvalidInput", (error) =>
        Effect.succeed(c.json({ error: error.message }, 400)),
      ),
      Effect.catchTag("OperationError", (error) =>
        Effect.logError({
          event: "request_failed",
          path: c.req.routePath,
          operation: error.operation,
          error: exceptionDetails(error),
          details: error.details,
        }).pipe(Effect.as(c.json({ error: "Request failed; check Worker logs" }, 502))),
      ),
      Effect.catchCause((cause) =>
        Effect.logError({
          event: "request_defect",
          error: Cause.pretty(cause),
        }).pipe(Effect.as(c.json({ error: "Request failed; check Worker logs" }, 502))),
      ),
    ),
    { signal: c.req.raw.signal },
  );
}

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");

  // The build that answered, on every answer a page can read it from: a loaded tab compares it with
  // the one it started on and reloads when a deploy replaced the Worker under it. A build that
  // cannot name itself sends nothing, so a client never compares a stamp that identifies no build.
  if (BUILD !== undefined) c.header(BUILD_HEADER, BUILD);
  await next();
});

app.get("/api/health", (c) => c.json({ ok: true }));

// Browser redirects cannot supply a bearer token; these routes enforce Access themselves.
app.route("/", githubSetupRoutes);

app.use("/api/*", async (c, next) => {
  const access = await Effect.runPromise(authorizeAccess(c.req.raw, c.env), {
    signal: c.req.raw.signal,
  });

  if (access !== "allowed") {
    const { status, error } = accessFailure(access);

    return c.json({ error }, status);
  }

  await next();
});

/**
 * The control plane: sessions list, accounts, settings, integrations, and the session-side state a
 * session object doesn't serve yet. Routes that act on one session reach their object through
 * `agentFor` (session-home.ts), or here when the owner owes that state first.
 */
const owner = (c: Context<{ Bindings: Env }>) => c.env.AGENT.getByName("owner");

/**
 * This request's sign-in: a valid access cookie is verified in the isolate and costs no object
 * call, and anything else asks the `auth` object once for a renewal (auth-request.ts).
 */
const session = (c: Context<{ Bindings: Env }>) => resolveSignIn(c.req.raw, c.env);

/**
 * The refusal a per-session route would answer for a session that has its own object, when the
 * route lives only on `owner`.
 *
 * Nothing routes through this any more: `refusedRoutes` is empty, because every `/api/sessions/:id…`
 * route is served by the object that hosts the session (`agentFor`/`routedRead`/`routedWrite`, and
 * `sessionRow` for the row). It is kept, and pinned to `refusedRoutes` by the route-walk test, so a
 * route that ever has to stay on `owner` gets the plain 409 instead of describing a different
 * conversation with the same local id. It asks `owner` nothing while no home exists
 * (session-home.ts).
 */
async function refuseHomedSession(c: Context<{ Bindings: Env }>) {
  const id = c.req.param("id");

  if (id === undefined || !(await sessionHasHome(c.env, id))) return undefined;

  return c.json({ error: SESSION_NOT_HOME }, 409);
}

/**
 * Nothing outside this origin changes anything. A browser puts `Origin` on every non-GET and
 * `Sec-Fetch-Site` on every request, so both must agree with this request; a request carrying
 * neither came from a non-browser client (a test, curl, another Worker), which no third-party page
 * can drive. The session cookies are `__Host-` and SameSite as well, so a cross-site form post
 * arrives without them at all.
 */
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c.req.raw))
    return c.json({ error: "Cross-origin request refused" }, 403);

  await next();
});

// Signing in needs only Cloudflare Access. So does creating the GitHub App, until someone owns it.
app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/auth" || c.req.path === "/api/auth/github") return next();

  if (
    c.req.path === "/api/integrations/github/setup" &&
    !(await Effect.runPromise(rpc("auth.owner", async () => await owner(c).authOwnerClaimed())))
  )
    return next();

  const signedIn = await session(c);

  // An auth object that cannot answer is an outage, not a sign-out — and never a sign-in.
  if (signedIn.state === "failed")
    return c.json({ error: "Request failed; check Worker logs" }, 502);

  // A sign-out recorded on another device: the cookies this browser holds are dead, so the answer
  // says why and clears them rather than looking like every other 401.
  if (signedIn.state === "revoked") {
    for (const header of clearedCookieHeaders()) c.header("Set-Cookie", header, { append: true });

    return c.json(SIGNED_OUT_ELSEWHERE, 401);
  }

  if (signedIn.state === "signed-out") return c.json({ error: "Sign in with GitHub" }, 401);

  // Set before the handler runs, so any response it builds carries the refreshed cookie. Raw
  // responses (the WebSocket proxies) drop it, and their next normal request renews instead.
  if (signedIn.state === "renewed")
    c.header("Set-Cookie", accessCookieHeader(signedIn.access), { append: true });

  await next();
});

app.use("/api/*", (c, next) => {
  // File writes are bounded by GitHub and platform request limits, not the general API cap.
  if (c.req.path === "/api/integrations/github/execute") return next();

  const prompt = c.req.method === "POST" && /^\/api\/sessions\/[^/]+\/messages$/.test(c.req.path);

  return bodyLimit({
    maxSize: prompt ? MAX_PROMPT_BYTES : 65_536,
    onError: (context) =>
      context.json({ error: prompt ? "Prompt body is too large" : "Body exceeds 64 KiB" }, 413),
  })(c, next);
});

const DEVICE_COOKIE = "__Host-dolly-github-device";

const cookie = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

// Private image bytes use the same Access + GitHub-owner authentication as transcripts.
app.get("/api/screenshots/:format/:hash", async (c) => {
  const { format, hash } = c.req.param();

  if (!/^(png|jpeg|gif|webp)$/.test(format) || !/^[a-f0-9]{64}$/.test(hash)) return c.notFound();
  const object = await c.env.SCREENSHOTS.get(`screenshots/${format}/${hash}`);

  if (!object) return c.notFound();

  return new Response(object.body, {
    headers: {
      "Content-Type": `image/${format}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});

app.get("/api/auth", async (c) => {
  const [state, signedIn] = await Promise.all([
    Effect.runPromise(rpc("auth.state", async () => await owner(c).authState())),
    session(c),
  ]);

  if ("error" in state) return c.json(state, 502);

  // An auth object that cannot answer is an outage, not a sign-out: the app retries rather than
  // showing its sign-in screen.
  if (signedIn.state === "failed")
    return c.json({ error: "Request failed; check Worker logs" }, 502);

  // Signing in needs only Access, so a signed-out browser still gets an answer here.
  if (signedIn.state === "renewed")
    c.header("Set-Cookie", accessCookieHeader(signedIn.access), { append: true });

  // A sign-in revoked somewhere else: this is often a page's first call, so it carries the same
  // signal as the 401 (auth-contract.ts) and clears the dead cookies, instead of answering "signed
  // out" with nothing for the client to show.
  if (signedIn.state === "revoked") {
    for (const header of clearedCookieHeaders()) c.header("Set-Cookie", header, { append: true });

    return c.json({
      ...state,
      user: null,
      build: BUILD ?? null,
      sid: null,
      ...SIGNED_OUT_ELSEWHERE,
    });
  }

  const identity =
    signedIn.state === "signed-in" || signedIn.state === "renewed" ? signedIn.identity : null;

  const user = identity ? { login: identity.login } : null;

  // Additive, for a loaded page: the build that answered, and which of its sign-ins is asking. A
  // build with no id reports none, rather than a value a client could mistake for one.
  const page = { build: BUILD ?? null, sid: identity?.sid ?? null };

  // Settings requires a connected App. Supply its display state only for the local fixture;
  // GitHub operations continue to read the real connection from the owner's storage.
  if (devSignedIn(c.env) && !state.github.connected)
    return c.json({ ...state, github: DEV_GITHUB_APP, ownerClaimed: true, user, ...page });

  return c.json({ ...state, user, ...page });
});

app.post("/api/auth/github", async (c) => {
  const result = await Effect.runPromise(rpc("auth.start", async () => await owner(c).authStart()));

  if ("error" in result) return c.json(result, 409);
  setCookie(c, DEVICE_COOKIE, result.flow, { ...cookie, sameSite: "Strict", maxAge: 900 });

  return c.json(result.status);
});

app.get("/api/auth/github", async (c) => {
  const flow = getCookie(c, DEVICE_COOKIE);

  if (!flow) return c.json({ state: "expired" });

  const result = await Effect.runPromise(
    rpc("auth.poll", async () => await owner(c).authPoll(flow)),
  );

  if ("error" in result) return c.json(result, 502);

  if (result.state === "awaiting_code") return c.json(result);

  deleteCookie(c, DEVICE_COOKIE, { path: "/", secure: true });

  if (result.state === "denied") return c.json(result, 403);

  if (result.state === "expired") return c.json(result);

  // A pre-`auth`-object `owner` (one that has not restarted since the deploy that added it) answers
  // the sign-in without `ownerId`, a field this route never asks it for. Its token is a legacy
  // record `owner` wrote after GitHub confirmed the owner, so hand it over as the renewal
  // credential and let the next request copy it (`renew` → `adopt`, auth.ts), which re-checks the
  // record's owner and expiry itself: a token nothing recorded signs this browser out, never in.
  // Safe to delete once no `owner` object can still be a version behind (one deploy, say).
  if (!Number.isSafeInteger(result.ownerId) || result.ownerId <= 0) {
    // Event name only: a sign-in answer must never carry a token or a login into a log.
    console.error(
      JSON.stringify({ event: "auth_sign_in_previous_version", operation: "auth.register" }),
    );
    c.header("Set-Cookie", renewalCookieHeader(result.session), { append: true });

    return c.json({ state: "signed_in", login: result.login });
  }

  // Record the sign-in before anything reaches the browser: a credential nothing stored would
  // sign the browser out again on its next request, so a failure here sets no cookie at all.
  let registered;

  try {
    registered = await c.env.AUTH.getByName("auth").register(Date.now(), {
      token: result.session,
      ownerId: result.ownerId,
      login: result.login,
      // The device list's own two columns, from this request: display text, nothing reads it.
      label: deviceLabel(c.req.header("User-Agent")),
      country: requestCountry(c.req.raw),
    });
  } catch (cause) {
    // Never the cause's details: they must not carry a token or key to a log.
    console.error(
      JSON.stringify({
        event: "auth_register_failed",
        operation: "auth.register",
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );

    // A final answer, not 502: the poll exchanged the device code (the `owner` record is gone and
    // GitHub refuses a second exchange), so the client's retry cannot finish this sign-in — it
    // would only ask again without the device cookie and be told the code "expired". 403 is the
    // one status the sign-in screen treats as over, so it shows this instead.
    return c.json(
      { error: "GitHub approved the sign-in, but dolly could not record it. Sign in again." },
      403,
    );
  }

  if (registered.state === "owner-mismatch") return c.json({ error: "Sign-in refused" }, 403);

  // The token was signed out before this exchange finished: nothing was recorded and no cookie is
  // set, so the browser lands signed out rather than half signed in with a dead credential.
  if (registered.state === "refused") return c.json({ error: "Sign-in refused" }, 403);

  c.header("Set-Cookie", renewalCookieHeader(result.session), { append: true });
  c.header("Set-Cookie", accessCookieHeader(registered.access), { append: true });

  return c.json({ state: "signed_in", login: result.login });
});

app.delete("/api/auth/session", async (c) => {
  const token = cookieValue(c.req.raw, RENEWAL_COOKIE) ?? "";

  try {
    // One object call: the tombstone, the record and the legacy copy in `owner` all go there.
    await c.env.AUTH.getByName("auth").signOut(Date.now(), token);
  } catch (cause) {
    // Nothing was revoked, so this browser is not signed out: keep its credential (the only handle
    // that can revoke the record) and say the sign-out failed, so pressing it again still works.
    console.error(
      JSON.stringify({
        event: "auth_signout_failed",
        operation: "auth.signOut",
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );

    return c.json({ error: "Request failed; check Worker logs" }, 502);
  }

  for (const header of clearedCookieHeaders()) c.header("Set-Cookie", header, { append: true });

  return c.json({ signedIn: false });
});

// The signed-in browsers, and signing one or all of them out (auth-routes.ts). Behind the sign-in
// gate and the cross-origin check above, like every other /api route.
app.route("/", authRoutes);

app.post("/api/auth/chatgpt", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;

      return c.json(yield* agent.startLogin);
    }),
  ),
);

app.get("/api/auth/chatgpt", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;

      return c.json(yield* agent.loginStatus);
    }),
  ),
);

app.put("/api/auth/chatgpt", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.text()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(LoginCallback))),
        Effect.mapError(
          () => new InvalidInput({ message: "Expected the redirected address as callbackUrl" }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.completeLogin(input);

      return c.json(result, result.state === "error" ? 400 : 200);
    }),
  ),
);

app.delete("/api/auth/chatgpt", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;

      return c.json(yield* agent.logout);
    }),
  ),
);

app.get("/api/usage", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const refresh = c.req.query("refresh") === "1";

      return c.json({
        providers: yield* rpc("usage.read", async () => await owner(c).usage(refresh)),
      });
    }),
  ),
);

app.get("/api/auth/anthropic", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      return c.json(yield* rpc("anthropic.status", async () => await owner(c).anthropicStatus()));
    }),
  ),
);

app.put("/api/auth/anthropic", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(AnthropicSetup)),
        Effect.mapError(() => new InvalidInput({ message: "Expected a Claude setup token" })),
      );

      const result = yield* rpc("anthropic.save", async () => await owner(c).anthropicSave(input));

      return c.json(result, "error" in result ? 400 : 200);
    }),
  ),
);

app.post("/api/auth/anthropic/test", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.text()).pipe(
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(AnthropicProbe))(body || "{}"),
        ),
        Effect.mapError(
          () =>
            new InvalidInput({ message: "Expected an optional model from the Anthropic catalog" }),
        ),
      );

      const result = yield* rpc("anthropic.test", async () => await owner(c).anthropicTest(input));

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.put("/api/auth/anthropic/transport", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ClaudeTransportSetting)),
        Effect.mapError(
          () => new InvalidInput({ message: 'Expected a transport: "direct" or "claude-code"' }),
        ),
      );

      return c.json(
        yield* rpc(
          "anthropic.transport",
          async () => await owner(c).anthropicTransport(input.transport),
        ),
      );
    }),
  ),
);

app.delete("/api/auth/anthropic", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      return c.json(yield* rpc("anthropic.logout", async () => await owner(c).anthropicLogout()));
    }),
  ),
);

app.get("/api/auth/opencode-go", (c) =>
  handle(
    c,
    rpc("opencode-go.status", async () => c.json(await owner(c).opencodeGoStatus())),
  ),
);

app.put("/api/auth/opencode-go", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OpenCodeGoSetup)),
        Effect.mapError(() => new InvalidInput({ message: "Expected an OpenCode API key" })),
      );

      const result = yield* rpc(
        "opencode-go.save",
        async () => await owner(c).opencodeGoSave(input),
      );

      return c.json(result, "error" in result ? 400 : 200);
    }),
  ),
);

app.post("/api/auth/opencode-go/test", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.text()).pipe(
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(OpenCodeGoProbe))(body || "{}"),
        ),
        Effect.mapError(
          () => new InvalidInput({ message: "Expected an optional OpenCode Go model" }),
        ),
      );

      const result = yield* rpc(
        "opencode-go.test",
        async () => await owner(c).opencodeGoTest(input),
      );

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

/** Settings' Refresh models: read the account's Go model list now and answer with the status. */
app.post("/api/auth/opencode-go/models", (c) =>
  handle(
    c,
    rpc("opencode-go.models.refresh", async () => c.json(await owner(c).opencodeGoRefreshModels())),
  ),
);

app.delete("/api/auth/opencode-go", (c) =>
  handle(
    c,
    rpc("opencode-go.logout", async () => c.json(await owner(c).opencodeGoLogout())),
  ),
);

app.get("/api/settings/model", (c) =>
  handle(
    c,
    rpc("settings.model.read", async () => c.json(await owner(c).defaultModel())),
  ),
);

app.put("/api/settings/model", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(DefaultModelSetting)),
        Effect.mapError(
          () =>
            new InvalidInput({
              message:
                "Expected model (a catalog model), thinkingLevel, speed (standard or fast), autoFallback, or fallbackModel, fallbackThinkingLevel and fallbackSpeed; null restores a built-in default or clears the fallback",
            }),
        ),
      );

      return c.json(
        yield* rpc("settings.model.write", async () => await owner(c).setDefaultModel(input)),
      );
    }),
  ),
);

app.get("/api/settings/chief", (c) =>
  handle(
    c,
    rpc("settings.chief.read", async () => c.json(await owner(c).chiefSettings())),
  ),
);

app.put("/api/settings/chief", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ChiefSetting)),
        Effect.mapError(() => new InvalidInput({ message: CHIEF_NAME_RULE })),
      );

      const result = yield* rpc("settings.chief.write", async () =>
        owner(c).setChiefName(input.name),
      );

      return result ? c.json(result) : c.json({ error: CHIEF_NAME_RULE }, 400);
    }),
  ),
);

app.get("/api/settings/preferences", (c) =>
  handle(
    c,
    rpc("settings.preferences.read", async () => c.json(await owner(c).preferences())),
  ),
);

app.put("/api/settings/preferences", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(PreferencesChange)),
        Effect.mapError(() => new InvalidInput({ message: PREFERENCES_RULE })),
      );

      return c.json(
        yield* rpc("settings.preferences.write", async () => await owner(c).setPreferences(input)),
      );
    }),
  ),
);

/**
 * The stored switch that lets `spawn_task` create workers in their own session objects. Off until
 * the owner turns it on; it governs new spawns only, so turning it off again leaves every recorded
 * home routing (session-home.ts). An optional `parents` list limits it to the parent sessions it
 * names (absent: every spawn, empty: none); each entry is a session id (the id its URL shows, or
 * its conversation id), trimmed, and there are at most SESSION_OBJECT_PARENTS_MAX of them.
 *
 * `web`, `orchestrator`, `chief` and `automation` are the per-kind switches beside it
 * (session-remote.ts): a session started from the web app that is not an orchestrator, a session
 * started as an orchestrator, the chief of staff, and a run of an automation. They are independent
 * of `enabled` and of each other, and absent means off. `web` and `orchestrator` choose the home a
 * new web start is created in (`startSession`); nothing reads `chief` or `automation` yet, so
 * storing either changes nothing. The PUT writes the whole value, so an omitted optional field
 * clears a stored one — the rule `parents` already follows.
 */
app.get("/api/settings/session-objects", (c) =>
  handle(
    c,
    rpc("settings.session-objects.read", async () => c.json(await owner(c).sessionObjects())),
  ),
);

app.put("/api/settings/session-objects", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        // Reject an unknown key instead of stripping it: a misspelt `parents` must be a 400, not
        // an unrestricted `{ enabled: true }` that sends every new spawn to its own object.
        Effect.flatMap(
          Schema.decodeUnknownEffect(SessionObjectsSettingBody, { onExcessProperty: "error" }),
        ),
        Effect.mapError(
          () =>
            new InvalidInput({
              message: `Expected { enabled: boolean, parents?: string[], web?: boolean, orchestrator?: boolean, chief?: boolean, automation?: boolean } with at most ${SESSION_OBJECT_PARENTS_MAX} session ids`,
            }),
        ),
      );

      const stored = yield* rpc(
        "settings.session-objects.write",
        async () =>
          await owner(c).setSessionObjects(input.enabled, input.parents, {
            web: input.web,
            orchestrator: input.orchestrator,
            chief: input.chief,
            automation: input.automation,
          }),
      );

      return c.json(stored);
    }),
  ),
);

/**
 * The window a rows route reads: `hours` from 1 to 48 (24 by default), or the body of the 400 that
 * says so. Shared by the three debug rows routes, so all three accept the same window and refuse
 * the same values.
 */
function rowsWindow(c: Context<{ Bindings: Env }>): { hours: number } | { error: string } {
  const hours = Number(c.req.query("hours") ?? 24);

  return Number.isInteger(hours) && hours >= 1 && hours <= 48
    ? { hours }
    : { error: "Expected hours from 1 to 48" };
}

/**
 * Owner-only like every `/api/*` route: the Agent's own SQLite row counters, per UTC hour, as the
 * `rows_read` log line sees them (rows-meter.ts). Read-only: it changes nothing.
 */
app.get("/api/debug/rows", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const window = rowsWindow(c);

      if ("error" in window) return c.json(window, 400);

      return c.json(yield* rpc("debug.rows", () => owner(c).rowsReport(window.hours)));
    }),
  ),
);

/**
 * `owner`'s report plus, for each session object it recorded a home for (the newest
 * `ROWS_ALL_CAP` of them), that object's totals, and the grand total: one call, only when it is
 * made, so the programme's last measurement can compare the control plane with its sessions.
 * Registered before `/api/debug/rows/:id`, which matches `all` as an id otherwise.
 */
app.get("/api/debug/rows/all", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const window = rowsWindow(c);

      if ("error" in window) return c.json(window, 400);

      return c.json(yield* rpc("debug.rows.all", () => owner(c).allRowsReport(window.hours)));
    }),
  ),
);

/**
 * The same report from the object that hosts one session (`session-<public id>`), for measuring
 * what the session objects cost: `GET /api/debug/rows` reads `owner`, this reads a session's own
 * meter, which never leaves that object. A session is named by its public id, its only unique
 * name; an id with no recorded home answers 404, and `owner` is never asked for its own report here.
 *
 * The existence check is `owner`'s recorded home (`homeRecorded`), not the routing gate: routing
 * answers a 16-character id from its shape alone, and every object can report a row meter, so the
 * shape would answer a report for an id no spawn ever minted.
 */
app.get("/api/debug/rows/:id", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const window = rowsWindow(c);

      if ("error" in window) return c.json(window, 400);

      const id = c.req.param("id");
      const homed = yield* rpc("debug.rows.session.home", () => homeRecorded(c.env, id));

      if (!homed) return c.json({ error: "Session not found" }, 404);

      const agent = yield* rpc("debug.rows.session.object", () => agentFor(c.env, id));

      return c.json(yield* rpc("debug.rows.session", () => agent.sessionRowsReport(window.hours)));
    }),
  ),
);

/**
 * The longest key `after` accepts: a key-value key, not a name the object has to look up.
 */
const STORAGE_AFTER_MAX = 512;

/**
 * What `GET /api/debug/storage` was asked to measure — one table (`table`, with `bytes=1` for its
 * value lengths) or one key prefix (`kv`, with `after` to continue a truncated page) — or the body of
 * the 400 that says what is wrong. Never both: one request measures one thing, so its cost stays
 * bounded to that thing.
 */
function storageAsk(c: Context<{ Bindings: Env }>): { ask: StorageAsk } | { error: string } {
  const table = c.req.query("table");
  const kv = c.req.query("kv");
  const after = c.req.query("after");
  const bytes = c.req.query("bytes");

  if (table !== undefined && kv !== undefined)
    return { error: "Expected at most one of table or kv" };

  if (bytes !== undefined && bytes !== "1") return { error: "Expected bytes=1" };

  if (bytes !== undefined && table === undefined)
    return { error: "Expected bytes only with table" };

  if (after !== undefined && kv === undefined) return { error: "Expected after only with kv" };

  for (const [name, value, most] of [
    ["table", table, STORAGE_NAME_MAX],
    ["kv", kv, STORAGE_NAME_MAX],
    ["after", after, STORAGE_AFTER_MAX],
  ] as const)
    if (value !== undefined && (value.length === 0 || value.length > most))
      return { error: `Expected ${name} to be 1 to ${most} characters` };

  return { ask: { table, kv, after, bytes: bytes === "1" } };
}

/**
 * Owner-only like every `/api/*` route: what one object's SQLite database holds, for seeing how much
 * of what a Durable Object stores is in which table (storage-report.ts).
 *
 * Read-only and never automatic: it runs only when it is called, and it measures one table (its row
 * count, or with `bytes=1` the byte length of its values) or one key prefix at a time. The database's
 * used bytes are a property read (`sql.databaseSize`: used pages, so freed pages do not count), so
 * asking without a `table` or `kv` costs one schema read. Per-table bytes are not available on this
 * platform (no `dbstat`, `PRAGMA page_count` refused), so a table's answer is its rows and, when
 * asked, the bytes of its values — never the pages it occupies.
 */
app.get("/api/debug/storage", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = storageAsk(c);

      if ("error" in parsed) return c.json(parsed, 400);

      const report = yield* rpc("debug.storage", () => owner(c).storageReport(parsed.ask));

      // A table the object does not hold names nothing: a 404 says so instead of an empty measure.
      return report ? c.json(report) : c.json({ error: "Table not found" }, 404);
    }),
  ),
);

/**
 * Empty: no `/api/sessions/:id…` route reads `owner`'s copy of a session any more. A homed session
 * answers its own transcript, history, prompts, messages and abort, the sidebar choices it owns (a
 * rename, archive, "keep in sidebar", a pin, a seen mark, the model settings), its child registry
 * (the parent's own document; api.ts's `children`), its sidebar row, and its queue with its order,
 * scheduler, CI wait and workspace (api.ts).
 *
 * The list and the middleware below are kept as the seam the route-walk test pins: a route that ever
 * needs to stay on `owner` goes here, and a refusal never parses a body or reaches the control
 * plane. While nothing is homed it costs at most one tiny `hasHomes` request a minute.
 *
 * Exported so the route-walk test can prove every `/api/sessions/:id…` route is in exactly one of
 * this list, `factsRoutes` and the routes a session object serves itself.
 */
export const refusedRoutes: readonly (readonly [string, string])[] = [];

/**
 * Empty: the row route was the last one `owner` answered from the facts a homed session pushed to it
 * (`remoteSessionRow`), and the object that hosts a session now answers it itself (`sessionRow` in
 * agent.ts, routed in api.ts), applying `owner`'s half of the row to the conversation it adopted.
 * `owner.remoteSessionRow` is kept as that path's reference answer, not as a route.
 *
 * Kept as the table the route-walk test pins, beside `refusedRoutes`: a route that has to be served
 * from `owner`'s copy of a session's pushed facts goes here. While nothing is homed the row costs
 * the same gate check every per-session read makes and then `owner`'s own row, exactly as before.
 */
export const factsRoutes: readonly (readonly [string, string])[] = [];

for (const [method, path] of refusedRoutes)
  app.on(method, path, async (c, next) => {
    const refused = await refuseHomedSession(c);

    if (refused) return refused;

    await next();
  });

app.get("/api/sessions", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = Schema.decodeUnknownOption(SessionScope)(c.req.query("scope") ?? "all");

      if (Option.isNone(parsed))
        return c.json({ error: "Expected scope active, archived, reviews or all" }, 400);

      const scope = parsed.value;
      const header = c.req.header("If-None-Match");
      const validators = header === undefined ? undefined : listValidators(header, scope);

      const page = yield* rpc("sessions.list", () =>
        owner(c).sessionsPage(
          scope,
          validators?.candidates.map(({ version }) => version),
        ),
      );

      if (validators && !page.notModified)
        console.info({
          event: "session_list_conditional_200",
          message: "session_list_conditional_200",
          ...page.bump,
          scope,
          ...listMiss(validators, page.version, page.reason),
        });

      c.header("ETag", `"${page.version}:${scope}"`);
      c.header(
        "X-Dolly-Counts",
        JSON.stringify({
          active: page.counts.active,
          archived: page.counts.archived,
          reviews: page.counts.reviews,
          all: page.counts.all,
        }),
      );
      c.header("X-Dolly-Pinned", String(page.counts.pinned));

      return page.notModified
        ? c.body(null, 304)
        : c.body(page.body ?? "", 200, { "Content-Type": "application/json" });
    }),
  ),
);

app.put("/api/sessions/:id", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionUpdate)),
        Effect.mapError(
          () => new InvalidInput({ message: "Expected an archived, kept or pinned boolean" }),
        ),
      );

      // Archive, "keep in sidebar", pin and seen are the session's own metadata (`session-meta:<id>`
      // in the object that hosts it), so the object that hosts it applies them and pushes the fresh
      // row: `owner` keeps no second copy of a choice about a conversation it does not have.
      const agent = yield* AgentApi;
      const result = yield* agent.updateSession(c.req.param("id"), input);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.put("/api/sessions/:id/title", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionRename)),
        Effect.mapError(() => new InvalidInput({ message: "Expected a title string" })),
      );

      // A title is the session's own metadata too, written (and redacted) by the object that hosts
      // it, which then pushes the row that shows it.
      const agent = yield* AgentApi;
      const result = yield* agent.renameSession(c.req.param("id"), input.title);

      if (!result) return c.json({ error: "Session not found" }, 404);

      // A title the rules refuse, or the chief of staff (named in Settings > Account).
      return c.json(result, "error" in result ? 400 : 200);
    }),
  ),
);

app.put("/api/sessions/:id/settings", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionSettings)),
        Effect.mapError(
          () =>
            new InvalidInput({
              message:
                "Expected a catalog model, thinkingLevel (off, minimal, low, medium, high, xhigh or max), speed (standard, fast or ultrafast), autoFallback, and/or the worker settings workerModel, workerThinkingLevel, workerSpeed and workerAutoFallback (each null to inherit)",
            }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.configureSession(c.req.param("id"), input);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.post("/api/sessions", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.text()).pipe(
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(NewSession))(body || "{}"),
        ),
        Effect.mapError(
          () =>
            new InvalidInput({
              message: "Expected an optional model from the OpenAI or Anthropic catalog",
            }),
        ),
      );

      const agent = yield* AgentApi;

      const result = yield* agent.createSession(parsed);

      return c.json(result, "error" in result ? 409 : 201);
    }),
  ),
);

app.post("/api/sessions/:id/workspace", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WorkspaceRequest)),
        Effect.mapError(() => new InvalidInput({ message: "Expected a workspace action" })),
      );

      const agent = yield* AgentApi;

      // The sandbox and the checkout belong to the object that hosts the session; `owner` holds
      // only the repository enrolment a session object asks it for (agent.ts's runWorkspace).
      const result = yield* agent.workspace(c.req.param("id"), input);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.get("/api/sessions/:id/children", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.children(c.req.param("id"));

      return result ? c.json(result) : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.post("/api/sessions/:id/children", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({ ...ChildRequest.fields, requestId: Message.fields.requestId }),
          ),
        ),
        Effect.mapError(
          () =>
            new InvalidInput({
              message:
                "Expected content, a UUID requestId, and optionally an OpenAI or Anthropic model, mode (ask, code or scratch), repo, branch and isolatedWorktree",
            }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.spawnChild(c.req.param("id"), parsed);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 202);
    }),
  ),
);

app.post("/api/sessions/:id/children/:childId/messages", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Message)),
        Effect.mapError(
          () => new InvalidInput({ message: "Expected content and a UUID requestId" }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.sendChild(c.req.param("id"), c.req.param("childId"), parsed);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 202);
    }),
  ),
);

app.get("/api/sessions/:id/children/:childId", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.childStatus(c.req.param("id"), c.req.param("childId"));

      return result && !("error" in result)
        ? c.json(result)
        : c.json({ error: "Child session not found" }, 404);
    }),
  ),
);

/**
 * The sign-in a socket upgrade is registered for: this request's own resolved sign-in, never a
 * header the browser sent. `undefined` means the socket is accepted untagged, as an upgrade from an
 * older Worker is: a dev-seed identity has no `auth` record to register, and dev keeps working.
 */
async function upgradeSid(c: Context<{ Bindings: Env }>) {
  const resolved = await session(c);

  if (resolved.state !== "signed-in" && resolved.state !== "renewed") return undefined;

  return SID.test(resolved.identity.sid) ? resolved.identity.sid : undefined;
}

/**
 * The one `auth` call an upgrade makes, before anything is forwarded: whether this sign-in may hold
 * a socket on the object that is about to accept it. A revoked sign-in gets the sign-out 401 the app
 * shows instead of its sign-in screen; an `auth` object that cannot answer (or answers a shape this
 * build does not know) gets a 503 and no socket, because a socket nobody can close must not exist.
 */
async function socketRefusal(
  c: Context<{ Bindings: Env }>,
  sid: string,
  host: string | undefined,
): Promise<Response | undefined> {
  const answer: UpgradeAnswer =
    host === undefined ? "unavailable" : await checkSocketHost(c.env, sid, host);

  if (answer === "ok") return undefined;

  return answer === "refused"
    ? c.json(SIGNED_OUT_ELSEWHERE, 401)
    : c.json({ error: "Sign-in check failed; retry" }, 503);
}

/** The sidebar's change feed (sessions-feed.ts): `{"type":"sessions"}` means refetch the list. */
app.get("/api/events", async (c) => {
  const origin = c.req.header("Origin");

  if (origin && origin !== new URL(c.req.url).origin)
    return c.json({ error: "Cross-origin WebSocket connections are forbidden" }, 403);

  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);

  const sid = await upgradeSid(c);

  const refused =
    sid === undefined ? undefined : await socketRefusal(c, sid, socketHostName("agent", "owner"));

  if (refused !== undefined) return refused;

  return owner(c).fetch(
    new Request("https://agent/sessions", {
      headers: {
        Upgrade: "websocket",
        ...(sid !== undefined && { [SID_HEADER]: sid }),
        ...(devSignedIn(c.env) && { [DEV_SEED_HEADER]: "1" }),
      },
    }),
  );
});

app.get("/api/sessions/:id/events", async (c) => {
  const origin = c.req.header("Origin");

  if (origin && origin !== new URL(c.req.url).origin)
    return c.json({ error: "Cross-origin WebSocket connections are forbidden" }, 403);

  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);

  const id = c.req.param("id");
  const url = new URL("https://agent/");
  url.searchParams.set("session", id);

  const sid = await upgradeSid(c);

  // One `auth` call per object this upgrade could land on: the stale-"no homes" re-ask below is the
  // only case that asks twice, and then the socket really could have gone to either object.
  const checks = new Map<string, Promise<UpgradeAnswer>>();

  const check = (host: string) => {
    const running = checks.get(host);

    if (running !== undefined) return running;

    const asked = checkSocketHost(c.env, sid ?? "", host);

    checks.set(host, asked);

    return asked;
  };

  // A session that has a home publishes its own events (session-home.ts). A stream cannot be
  // replayed, so this retries only the upgrade: a not-found from an object that hosts no such
  // conversation opened nothing (see `routedStream`).
  return routedStream(c.env, id, async (agent) => {
    if (sid !== undefined) {
      const host = socketHostName("agent", agent.id.name);

      // An object this build cannot name cannot be closed later, so it is not given the socket.
      if (host === undefined) return c.json({ error: "Sign-in check failed; retry" }, 503);

      const answer = await check(host);

      if (answer === "refused") return c.json(SIGNED_OUT_ELSEWHERE, 401);

      if (answer === "unavailable") return c.json({ error: "Sign-in check failed; retry" }, 503);
    }

    return agent.fetch(
      new Request(url, {
        headers: {
          Upgrade: "websocket",
          ...(sid !== undefined && { [SID_HEADER]: sid }),
          ...(devSignedIn(c.env) && { [DEV_SEED_HEADER]: "1" }),
        },
      }),
    );
  });
});

const HistoryQuery = Schema.Struct({
  through: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  limit: Schema.optional(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: HISTORY_PAGE_LIMIT }),
    ),
  ),
});

/** Transcript entries before a view's window, oldest first, so the browser can scroll back to the start. */
app.get("/api/sessions/:id/history", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const query = yield* Schema.decodeUnknownEffect(HistoryQuery)(c.req.query()).pipe(
        Effect.mapError(
          () =>
            new InvalidInput({
              message: `Expected a non-negative integer through and an optional limit from 1 to ${HISTORY_PAGE_LIMIT}`,
            }),
        ),
      );

      const agent = yield* AgentApi;

      const result = yield* agent.history(
        c.req.param("id"),
        query.through,
        query.limit ?? HISTORY_PAGE_LIMIT,
      );

      return result
        ? c.body(result, 200, { "Content-Type": "application/json" })
        : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

const PromptsQuery = Schema.Struct({
  through: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});

/** Every prompt at or before a view's window, so the conversation's rail can reach turns not yet loaded. */
app.get("/api/sessions/:id/prompts", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const query = yield* Schema.decodeUnknownEffect(PromptsQuery)(c.req.query()).pipe(
        Effect.mapError(
          () => new InvalidInput({ message: "Expected a non-negative integer through" }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.prompts(c.req.param("id"), query.through);

      return result
        ? c.body(result, 200, { "Content-Type": "application/json" })
        : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

/**
 * One row, for a deep link into a scope the sidebar has not loaded yet. `sessionRow` (api.ts) reads
 * through the object that serves the session (`routedRead`): a session without a home gets `owner`'s
 * row, exactly as before; a homed one gets the row its own object builds from the conversation it
 * adopted, never `owner`'s row for the local conversation that shares its id.
 *
 * Access is unchanged: this route sits behind the same `/api/*` middleware as every other one
 * (Cloudflare Access, then the signed-in owner), because only the call inside it moved.
 */
app.get("/api/sessions/:id/row", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.sessionRow(c.req.param("id"));

      return result ? c.json(result) : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.get("/api/sessions/:id", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.transcript(c.req.param("id"));

      return result
        ? c.body(result, 200, { "Content-Type": "application/json" })
        : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.post("/api/sessions/:id/messages", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(PromptMessage)),
        Effect.mapError(
          () =>
            new InvalidInput({
              message:
                "Expected content or attachments, a UUID requestId, at most 4 PNG, JPEG, GIF or WebP images under 5 MB each and at most 4 PDFs of 100 pages in all and at most 10 other files, with attachments totalling at most 20 MB",
            }),
        ),
      );

      const agent = yield* AgentApi;

      const result = yield* agent.prompt(
        c.req.param("id"),
        parsed.content,
        parsed.requestId,
        parsed.images,
        parsed.documents,
        parsed.files,
      );

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 202);
    }),
  ),
);

/** A queued submission's ID from the path, or undefined when it isn't a positive integer. */
function queuedSubmission(c: Context<{ Bindings: Env }>) {
  const submissionId = Number(c.req.param("submissionId"));

  return Number.isSafeInteger(submissionId) && submissionId > 0 ? submissionId : undefined;
}

app.post("/api/sessions/:id/queue/:submissionId/steer", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const submissionId = queuedSubmission(c);

      if (submissionId === undefined)
        return c.json({ error: "Expected a positive submission ID" }, 400);

      const agent = yield* AgentApi;
      const result = yield* agent.steerQueued(c.req.param("id"), submissionId);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 202);
    }),
  ),
);

/** Interrupt and send now: stop the running turn and deliver this queued message at once. */
app.post("/api/sessions/:id/queue/:submissionId/interrupt", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const submissionId = queuedSubmission(c);

      if (submissionId === undefined)
        return c.json({ error: "Expected a positive submission ID" }, 400);

      const agent = yield* AgentApi;
      const result = yield* agent.interruptQueued(c.req.param("id"), submissionId);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 202);
    }),
  ),
);

app.delete("/api/sessions/:id/queue/:submissionId", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const submissionId = queuedSubmission(c);

      if (submissionId === undefined)
        return c.json({ error: "Expected a positive submission ID" }, 400);

      const agent = yield* AgentApi;
      const result = yield* agent.withdrawQueued(c.req.param("id"), submissionId);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.post("/api/sessions/:id/queue/:submissionId/edit", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const submissionId = queuedSubmission(c);

      if (submissionId === undefined)
        return c.json({ error: "Expected a positive submission ID" }, 400);

      const agent = yield* AgentApi;
      const result = yield* agent.editQueued(c.req.param("id"), submissionId);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

const QueueOrder = Schema.Struct({
  order: Schema.Array(Schema.Int.check(Schema.isGreaterThan(0))).check(Schema.isMaxLength(500)),
});

app.put("/api/sessions/:id/queue", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(QueueOrder)),
        Effect.mapError(
          () => new InvalidInput({ message: "Expected an order of positive submission IDs" }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.reorderQueue(c.req.param("id"), parsed.order);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 200);
    }),
  ),
);

app.get("/api/sessions/:id/scheduled", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.scheduledPrompts(c.req.param("id"));

      return result ? c.json(result) : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.post("/api/sessions/:id/scheduled", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const parsed = yield* Effect.tryPromise(() => c.req.json<unknown>()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({ ...Message.fields, at: Schema.String.check(Schema.isMaxLength(64)) }),
          ),
        ),
        Effect.mapError(
          () =>
            new InvalidInput({
              message: "Expected content, an ISO 8601 at with an offset and a UUID requestId",
            }),
        ),
      );

      const agent = yield* AgentApi;
      const result = yield* agent.schedulePrompt(c.req.param("id"), parsed);

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 409 : 201);
    }),
  ),
);

app.delete("/api/sessions/:id/scheduled/:scheduleId", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;

      const result = yield* agent.cancelScheduledPrompt(
        c.req.param("id"),
        c.req.param("scheduleId"),
      );

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 404 : 200);
    }),
  ),
);

app.get("/api/sessions/:id/wait", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.ciWait(c.req.param("id"));

      return result ? c.json(result) : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.delete("/api/sessions/:id/wait", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.cancelCiWait(c.req.param("id"));

      if (!result) return c.json({ error: "Session not found" }, 404);

      return c.json(result, "error" in result ? 404 : 200);
    }),
  ),
);

app.post("/api/sessions/:id/abort", (c) =>
  handle(
    c,
    Effect.gen(function* () {
      const agent = yield* AgentApi;
      const result = yield* agent.abort(c.req.param("id"));

      return result ? c.json(result) : c.json({ error: "Session not found" }, 404);
    }),
  ),
);

app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();

  return Effect.runPromise(
    Effect.logError({
      event: "http_failure",
      error: exceptionDetails(error),
    }).pipe(Effect.as(c.json({ error: "Request failed; check Worker logs" }, 502))),
  );
});

app.route("/", githubRoutes);

app.route("/", slackRoutes);

app.route("/", mcpRoutes);

app.route("/", automationRoutes);

app.route("/", projectsRoutes);

export default app;

export { GitHubIngress } from "./github-ingress";

export { SlackIngress } from "./slack-ingress";

export { AutomationIngress } from "./automation-ingress";

export { WorkspaceOutbound } from "./git-transport";

export { SandboxOutbound } from "./browser-workspace";
