import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { MAX_WEBHOOK_BYTES } from "./github-webhook";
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
