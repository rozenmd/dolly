import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { MAX_WEBHOOK_BYTES, isCiWebhook } from "./github-webhook";
import { CI_AUTH_NAME, ciRepositoryName } from "./github-ci";
import { rpc } from "./operations";
import type { Env } from "./env";

const retryOwnerWebhook = (error: Error) =>
  Object.getPrototypeOf(error) === Error.prototype &&
  error.name === "Error" &&
  !Predicate.hasProperty(error, "_tag") &&
  !(Predicate.hasProperty(error, "overloaded") && error.overloaded === true) &&
  ((Predicate.hasProperty(error, "durableObjectReset") && error.durableObjectReset === true) ||
    error.message === "Durable Object reset because its code was updated.");

export class GitHubIngress extends WorkerEntrypoint<Env> {
  private async ciWebhook(body: ArrayBuffer, signature: string, event: string) {
    if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return { status: 401 };

    const verify = () =>
      this.env.GITHUB_INBOX.getByName(CI_AUTH_NAME).receiveCiWebhook(body, signature, event);

    let verified = await verify();

    if ("sync" in verified) {
      try {
        await this.env.AGENT.getByName("owner").syncGithubCiAuth();
      } catch {
        return { status: 503 };
      }

      verified = await verify();
    }

    if (verified.status !== 202 || verified.kind !== "ci") return verified;

    const ci = verified.ci;

    const sessions = await this.env.GITHUB_INBOX.getByName(
      ciRepositoryName(ci.repository),
    ).ciSubscribers(ci.repository);

    await Promise.allSettled(
      sessions.map((session) => this.env.AGENT.getByName(session).nudgeCi(ci)),
    );

    return verified;
  }

  override async fetch(request: Request) {
    if (new URL(request.url).pathname !== "/hooks/github" || request.method !== "POST")
      return new Response("Not found", { status: 404 });
    const app = new Hono();
    app.use("*", async (c, next) => {
      const headers = new Headers(c.req.raw.headers);
      headers.delete("Content-Length");
      c.req.raw = new Request(c.req.raw, { headers });
      await next();
    });
    app.use("*", bodyLimit({ maxSize: MAX_WEBHOOK_BYTES }));
    app.post("/hooks/github", async (c) => {
      const signature = c.req.header("X-Hub-Signature-256") ?? "";
      const event = c.req.header("X-GitHub-Event") ?? "";
      const body = await c.req.arrayBuffer();

      if (isCiWebhook(event)) {
        const result = await this.ciWebhook(body, signature, event);

        return new Response(null, { status: result.status });
      }

      const callOwner = () =>
        this.env.AGENT.getByName("owner").githubWebhook(body, signature, event);

      const result = await Effect.runPromise(
        rpc("github.webhook", async () => {
          try {
            return await callOwner();
          } catch (error) {
            if (!(error instanceof Error) || !retryOwnerWebhook(error)) throw error;
            await scheduler.wait(100);

            return await callOwner();
          }
        }),
      );

      return new Response(null, { status: result.status });
    });

    return app.fetch(request);
  }
}
