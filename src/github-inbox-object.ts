import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import { GitHubDeliverySchema, githubThreadKey } from "./github-inbox";
import { deliveryKey, type GitHubDelivery } from "./github-webhook";

const OWNER = "owner";

const PENDING_PREFIX = "pending:";

const SEEN_PREFIX = "seen:";

const TAKEN_PREFIX = "taken:";

const THREAD_KEY = "inbox:thread";

const DRAIN_KEY = "inbox:drain";

const PENDING_PER_DRAIN = 10;

const PAGES_PER_DRAIN = 5;

const DRAIN_FIRST_MS = 5_000;

const DRAIN_MAX_MS = 15 * 60_000;

const DRAIN_SLOW_MS = 6 * 60 * 60_000;

const DRAIN_SLOW_AFTER_MS = 24 * 60 * 60_000;

const STUCK_LOG_MS = 24 * 60 * 60_000;
const STUCK_WEEK_MS = 7 * 24 * 60 * 60_000;

function pendingKey(key: string, at: number): string {
  return `${PENDING_PREFIX}${String(at).padStart(15, "0")}:${key}`;
}

export function githubInboxName(threadKey: string): string {
  const encode = (text: string) => new TextEncoder().encode(text);

  const lane = (offset: bigint, prime: bigint) => {
    let hash = offset;

    for (const byte of encode(threadKey))
      hash = ((hash ^ BigInt(byte)) * prime) & 0xffffffffffffffffn;

    return hash.toString(16).padStart(16, "0");
  };

  return `github-inbox-${lane(0xcbf29ce484222325n, 0x100000001b3n)}${lane(0x84222325cbf29ce4n, 0x100000001b3n)}`;
}

const Pending = Schema.Struct({
  thread: Schema.String,
  delivery: GitHubDeliverySchema,
  at: Schema.Number,
});

type Pending = typeof Pending.Type;

const Drain = Schema.Struct({
  attempts: Schema.Number,
  nextAt: Schema.Number,
  stuckAt: Schema.optional(Schema.Number),
  weekAt: Schema.optional(Schema.Number),
  after: Schema.optional(Schema.String),
});

type Drain = typeof Drain.Type;

export const GitHubAcceptAnswer = Schema.Union([
  Schema.Struct({ accepted: Schema.Literal(true), duplicate: Schema.Boolean }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubAcceptAnswer = typeof GitHubAcceptAnswer.Type;

export const GitHubPendingAnswer = Schema.Struct({ pending: Schema.Boolean });

export type GitHubPendingAnswer = typeof GitHubPendingAnswer.Type;

export const GitHubThreadHostAnswer = Schema.Union([
  Schema.Struct({ publicId: Schema.String }),
  Schema.Struct({ none: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubThreadHostAnswer = typeof GitHubThreadHostAnswer.Type;

export const GitHubCreateForAnswer = Schema.Union([
  Schema.Struct({ publicId: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubCreateForAnswer = typeof GitHubCreateForAnswer.Type;

const DeliverAnswer = Schema.Union([
  Schema.Struct({ task: Schema.String }),
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export class GitHubInbox extends DurableObject<Env> {
  async accept(threadKey: string, event: GitHubDelivery): Promise<GitHubAcceptAnswer> {
    const delivery = Option.getOrUndefined(Schema.decodeUnknownOption(GitHubDeliverySchema)(event));

    if (delivery === undefined) return { error: "A GitHub delivery this build cannot read." };

    if (githubThreadKey(delivery) !== threadKey)
      return { error: "This delivery belongs to another thread." };

    const stored = await this.ctx.storage.get<string>(THREAD_KEY);

    if (stored !== undefined && stored !== threadKey) {
      console.warn("github_inbox_thread_mismatch", {
        event: "github_inbox_thread_mismatch",
        expected: stored,
        named: threadKey,
      });

      return { error: "This inbox belongs to another thread." };
    }

    const key = deliveryKey(delivery);
    const seenKey = `${SEEN_PREFIX}${key}`;

    const duplicate = await this.ctx.storage.transaction(async (tx) => {
      const seenAt = await tx.get<number>(seenKey);

      if (seenAt !== undefined) {
        if ((await tx.getAlarm()) === null && (await tx.get(pendingKey(key, seenAt))) !== undefined)
          await tx.setAlarm(Date.now());

        return true;
      }

      const at = Date.now();

      await tx.put({
        [seenKey]: at,
        [pendingKey(key, at)]: { thread: threadKey, delivery, at } satisfies Pending,
        ...(stored === undefined && { [THREAD_KEY]: threadKey }),
      });
      await tx.setAlarm(at);

      return false;
    });

    return { accepted: true, duplicate };
  }

  async pending(threadKey: string, deliveryKey: string): Promise<GitHubPendingAnswer> {
    const stored = await this.ctx.storage.get<string>(THREAD_KEY);

    if (stored !== undefined && stored !== threadKey) return { pending: true };

    if ((await this.ctx.storage.get(`${SEEN_PREFIX}${deliveryKey}`)) === undefined)
      return { pending: false };

    return { pending: (await this.ctx.storage.get(`${TAKEN_PREFIX}${deliveryKey}`)) === undefined };
  }

  async alarm(): Promise<void> {
    const { drained, after } = await this.drain();

    if (drained) return;

    const pending = await this.ctx.storage.list<Pending>({ prefix: PENDING_PREFIX, limit: 1 });

    const oldest = [...pending.values()]
      .map((value) => Option.getOrUndefined(Schema.decodeUnknownOption(Pending)(value))?.at)
      .find((at) => at !== undefined);

    const state = Option.getOrUndefined(
      Schema.decodeUnknownOption(Drain)(await this.ctx.storage.get(DRAIN_KEY)),
    );

    const attempts = (state?.attempts ?? 0) + 1;
    const waited = oldest === undefined ? 0 : Date.now() - oldest;

    const base =
      waited >= DRAIN_SLOW_AFTER_MS
        ? DRAIN_SLOW_MS
        : Math.min(2 ** (attempts - 1) * DRAIN_FIRST_MS, DRAIN_MAX_MS);

    const delay = Math.round(base * (0.8 + Math.random() * 0.4));

    await this.ctx.storage.put(DRAIN_KEY, {
      attempts,
      nextAt: Date.now() + delay,
      ...(after !== undefined && { after }),
      ...(state?.stuckAt !== undefined && { stuckAt: state.stuckAt }),
      ...(state?.weekAt !== undefined && { weekAt: state.weekAt }),
    } satisfies Drain);

    await this.ctx.storage.setAlarm(Date.now() + delay);

    if (oldest !== undefined && waited >= STUCK_LOG_MS && state?.stuckAt === undefined) {
      console.warn("github_inbox_delivery_stuck", {
        event: "github_inbox_delivery_stuck",
        waited,
        attempts,
      });

      await this.ctx.storage.put(DRAIN_KEY, {
        attempts,
        nextAt: Date.now() + delay,
        stuckAt: Date.now(),
        ...(after !== undefined && { after }),
        ...(state?.weekAt !== undefined && { weekAt: state.weekAt }),
      } satisfies Drain);
    }

    if (oldest !== undefined && waited >= STUCK_WEEK_MS && state?.weekAt === undefined) {
      console.warn("github_inbox_delivery_stuck_week", {
        event: "github_inbox_delivery_stuck_week",
        waited,
        attempts,
      });

      await this.ctx.storage.put(DRAIN_KEY, {
        attempts,
        nextAt: Date.now() + delay,
        ...(state?.stuckAt !== undefined && { stuckAt: state.stuckAt }),
        ...(after !== undefined && { after }),
        weekAt: Date.now(),
      } satisfies Drain);
    }
  }

  private async drain(): Promise<{ drained: boolean; after?: string }> {
    const state = Option.getOrUndefined(
      Schema.decodeUnknownOption(Drain)(await this.ctx.storage.get(DRAIN_KEY)),
    );

    let resume = state?.after;
    let pages = 0;

    while (pages < PAGES_PER_DRAIN) {
      const range = resume === undefined ? {} : { startAfter: resume };

      const page = await this.ctx.storage.list<unknown>({
        prefix: PENDING_PREFIX,
        limit: PENDING_PER_DRAIN,
        ...range,
      });

      if (page.size === 0) {
        resume = undefined;
        break;
      }

      pages += 1;

      let found = 0;

      for (const [pendingKey, value] of page.entries()) {
        const pending = Option.getOrUndefined(Schema.decodeUnknownOption(Pending)(value));

        if (pending === undefined) {
          if (!this.unreadable.has(pendingKey)) {
            this.unreadable.add(pendingKey);
            console.warn("github_inbox_unreadable", {
              event: "github_inbox_unreadable",
              key: pendingKey,
            });
          }

          resume = pendingKey;
          continue;
        }

        found += 1;

        const answered = await this.deliver(pending);

        if (!answered) return { drained: false, ...(resume !== undefined && { after: resume }) };

        await this.ctx.storage.transaction(async (tx) => {
          await tx.put(`${TAKEN_PREFIX}${deliveryKey(pending.delivery)}`, Date.now());
          await tx.delete(pendingKey);
        });

        resume = pendingKey;
      }

      if (found > 0) break;
    }

    const left = await this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: 1 });

    if (left.size > 0) return { drained: false, ...(resume !== undefined && { after: resume }) };

    await this.ctx.storage.delete(DRAIN_KEY);

    return { drained: true };
  }

  private async deliver(pending: Pending): Promise<boolean> {
    const owner = this.env.AGENT.getByName(OWNER);
    const key = githubThreadKey(pending.delivery);

    let host: GitHubThreadHostAnswer;

    try {
      host = Option.getOrUndefined(
        Schema.decodeUnknownOption(GitHubThreadHostAnswer)(
          await owner.githubThreadHost(key, pending.delivery),
        ),
      ) ?? { error: "The owner answered a thread host this build cannot read." };
    } catch (error) {
      console.warn("github_inbox_host_failed", {
        event: "github_inbox_host_failed",
        ...details(error instanceof Error ? error : new Error(String(error))),
      });

      return false;
    }

    if ("error" in host) {
      console.warn("github_inbox_host_refused", {
        event: "github_inbox_host_refused",
        error: host.error,
      });

      return false;
    }

    let publicId: string | undefined = "publicId" in host ? host.publicId : undefined;

    if (publicId === undefined) {
      let created: GitHubCreateForAnswer;

      try {
        created = Option.getOrUndefined(
          Schema.decodeUnknownOption(GitHubCreateForAnswer)(
            await owner.githubCreateFor(key, pending.delivery),
          ),
        ) ?? { error: "The owner answered a creation this build cannot read." };
      } catch (error) {
        console.warn("github_inbox_create_failed", {
          event: "github_inbox_create_failed",
          ...details(error instanceof Error ? error : new Error(String(error))),
        });

        return false;
      }

      if ("error" in created) {
        console.warn("github_inbox_create_refused", {
          event: "github_inbox_create_refused",
          error: created.error,
        });

        return false;
      }

      publicId = created.publicId;
    }

    const session = this.env.AGENT.getByName(`session-${publicId}`);

    let answer: unknown;

    try {
      answer = await session.githubDeliver(pending.delivery);
    } catch (error) {
      console.warn("github_inbox_deliver_failed", {
        event: "github_inbox_deliver_failed",
        ...details(error instanceof Error ? error : new Error(String(error))),
      });

      return false;
    }

    const delivered = Option.getOrUndefined(Schema.decodeUnknownOption(DeliverAnswer)(answer));

    if (delivered === undefined || "error" in delivered || "notYet" in delivered) {
      console.warn("github_inbox_deliver_waiting", {
        event: "github_inbox_deliver_waiting",
        ...(delivered !== undefined && "error" in delivered && { error: delivered.error }),
      });

      return false;
    }

    return true;
  }

  private readonly unreadable = new Set<string>();
}

function details(error: Error) {
  return { name: error.name, message: error.message };
}
