import * as Effect from "effect/Effect";
import api from "./index";
import { accessFailure, authorizeAccess } from "./access";
import { accessCookieHeader } from "./auth-cookie";
import { resolveSignIn } from "./auth-request";
import start from "../web/server";
import type { Env } from "./env";

export {
  Agent,
  GitHubInbox,
  Auth,
  Projects,
  TranscriptSearch,
  Sandbox,
  GitHubIngress,
  SlackIngress,
  AutomationIngress,
  WorkspaceOutbound,
  PreviewOutbound,
  PreviewSocketIngress,
  SandboxOutbound,
  ClaudeCode,
  ClaudeCodeOutbound,
} from "./index";

/** A page load: the browser is asking for a document, not for an asset or a socket. */
const navigates = (request: Request) => {
  const destination = request.headers.get("Sec-Fetch-Dest");

  return destination === "document" || request.headers.get("Sec-Fetch-Mode") === "navigate";
};

/** The asset when the build has one, otherwise the rendered app; always uncached. */
async function serve(request: Request, env: Env) {
  const asset = await env.ASSETS.fetch(request);

  if (asset.status !== 404) return asset;

  const response = await start.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");

  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api" || pathname.startsWith("/api/")) return api.fetch(request, env, ctx);

    const access = await Effect.runPromise(authorizeAccess(request, env), {
      signal: request.signal,
    });

    if (access !== "allowed") {
      const { error, status } = accessFailure(access, "web app");

      return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
    }

    // A page load renews the same way an API request does, so a browser's ten-minute access cookie
    // is refreshed without an API call. Assets and sockets renew nothing: they change no state.
    const signedIn = navigates(request) ? await resolveSignIn(request, env) : undefined;
    const response = await serve(request, env);

    if (signedIn?.state !== "renewed") return response;

    const headers = new Headers(response.headers);
    headers.append("Set-Cookie", accessCookieHeader(signedIn.access));
    headers.set("Cache-Control", "no-store");

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
