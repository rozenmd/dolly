import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import { GitHubDeliverAnswerSchema, GitHubDeliverySchema, githubThreadKey } from "./github-inbox";
import { deliveryKey, type GitHubDelivery } from "./github-webhook";
import { verifyCiWebhook } from "./github";
import {
  CI_AUTH_KEY,
  CI_AUTH_NAME,
  CI_AUTH_REFRESH_AHEAD_MS,
  CI_AUTH_TTL_MS,
  MAX_CI_SUBSCRIPTIONS,
  CI_SUBSCRIPTIONS_KEY,
  CiAuthRecord,
  type CiAuthSnapshot,
  ciRepositoryName,
  type CiSubscription,
} from "./github-ci";
import { publicIdOf } from "./session-id";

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

const Blocked = Schema.Literals(["missing-session", "invalid-thread"]);

const Pending = Schema.Struct({
  thread: Schema.String,
  delivery: GitHubDeliverySchema,
  at: Schema.Number,
  blocked: Schema.optional(Blocked),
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

export const GitHubPendingAnswer = Schema.Struct({
  pending: Schema.Boolean,
  blocked: Schema.optional(Schema.Literal(true)),
});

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

export const GitHubGetOrCreateAnswer = Schema.Union([
  GitHubCreateForAnswer,
  Schema.Struct({ createError: Schema.String }),
  Schema.Struct({ createFailure: Schema.Struct({ name: Schema.String, message: Schema.String }) }),
  Schema.Struct({ taken: Schema.Literal(true) }),
  Schema.Struct({ blocked: Schema.Literal("invalid-thread") }),
]);

export type GitHubGetOrCreateAnswer = typeof GitHubGetOrCreateAnswer.Type;

export const GitHubRepairThreadAnswer = Schema.Union([
  Schema.Struct({ retry: Schema.Boolean }),
  Schema.Struct({ missing: Schema.Literal(true) }),
]);

export type GitHubRepairThreadAnswer = typeof GitHubRepairThreadAnswer.Type;

type DeliveryResult = "taken" | "waiting" | typeof Blocked.Type;

function matchesRow(thread: string, key: string, row: Pending): boolean {
  return (
    row.thread === thread &&
    githubThreadKey(row.delivery) === thread &&
    key === pendingKey(deliveryKey(row.delivery), row.at)
  );
}

type CiAuthLease = { id: string; until: number; published?: boolean };

type CiAuthAnswer = (Effect.Success<ReturnType<typeof verifyCiWebhook>> | { status: 503 }) & {
  refresh?: { id: string; fence: string | null };
};

export class GitHubInbox extends DurableObject<Env> {
  private thread: string | undefined;
  private arrivalVersion = 0;
  private checkedThrough: string | undefined;

  private ciAuthGeneration = 0;
  private ciAuthLease?: CiAuthLease;

  private requireCiAuthObject() {
    if (this.ctx.id.name !== CI_AUTH_NAME) throw new Error("Not the CI authentication object");
  }

  async ciAuthFence() {
    this.requireCiAuthObject();

    return (await this.ctx.storage.get<CiAuthRecord>(CI_AUTH_KEY))?.fence ?? null;
  }

  async invalidateCiAuth() {
    this.requireCiAuthObject();
    const fence = crypto.randomUUID();
    this.ciAuthGeneration += 1;

    if (this.ciAuthLease) this.ciAuthLease.published = false;
    this.ciAuthLease = undefined;
    await this.ctx.storage.put(CI_AUTH_KEY, { fence } satisfies CiAuthRecord);

    return fence;
  }

  async publishCiAuth(fence: string | null, snapshot: CiAuthSnapshot, lease?: string) {
    this.requireCiAuthObject();

    const record = Schema.decodeUnknownSync(CiAuthRecord)({
      fence,
      snapshot,
      publishedAt: Date.now(),
    });

    const published = await this.ctx.storage.transaction(async (tx) => {
      const current = await tx.get<CiAuthRecord>(CI_AUTH_KEY);

      if ((current?.fence ?? null) !== fence) return false;

      if (
        lease !== undefined &&
        (this.ciAuthLease?.id !== lease || this.ciAuthLease.until <= Date.now())
      )
        return false;

      if (lease === undefined) this.ciAuthGeneration += 1;
      await tx.put(CI_AUTH_KEY, record);

      return true;
    });

    if (published && lease !== undefined && this.ciAuthLease?.id === lease)
      this.ciAuthLease.published = true;

    return published;
  }

  failCiAuthRefresh(id: string) {
    this.requireCiAuthObject();

    if (this.ciAuthLease?.id === id) this.ciAuthLease.published ??= false;
  }

  private claimCiAuthRefresh(fence: string | null, now: number) {
    const id = crypto.randomUUID();
    this.ciAuthLease = { id, until: now + 5_000 };

    return { id, fence };
  }

  private async awaitCiAuthRefresh(lease: CiAuthLease, remaining: number) {
    while (lease.published === undefined && remaining > 0 && Date.now() < lease.until) {
      const step = Math.min(remaining, 100);
      await scheduler.wait(step);
      remaining -= step;
    }

    return lease.published === true;
  }

  async receiveCiWebhook(body: ArrayBuffer, signature: string, event: string) {
    this.requireCiAuthObject();

    return this.verifyCiAuth(body, signature, event);
  }

  private async verifyCiAuth(
    body: ArrayBuffer,
    signature: string,
    event: string,
    waited = false,
  ): Promise<CiAuthAnswer> {
    const generation = this.ciAuthGeneration;
    const raw = await this.ctx.storage.get(CI_AUTH_KEY);
    const record = Option.getOrUndefined(Schema.decodeUnknownOption(CiAuthRecord)(raw));
    const unavailable = { status: 503 as const };
    const now = Date.now();

    if (generation !== this.ciAuthGeneration) return unavailable;

    const expires = (record?.publishedAt ?? 0) + CI_AUTH_TTL_MS;

    if (
      !record?.snapshot ||
      record.publishedAt === undefined ||
      record.publishedAt > now ||
      now >= expires
    ) {
      if (waited) return unavailable;

      const active = this.ciAuthLease;

      if (active && now < active.until) {
        if (await this.awaitCiAuthRefresh(active, active.until - now))
          return this.verifyCiAuth(body, signature, event, true);

        return unavailable;
      }

      const fence =
        Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.Struct({ fence: CiAuthRecord.fields.fence }))(raw),
        )?.fence ?? null;

      return { ...unavailable, refresh: this.claimCiAuthRefresh(fence, now) };
    }

    const result = await Effect.runPromise(
      verifyCiWebhook(record.snapshot, body, signature, event),
    );

    const verifiedAt = Date.now();

    if (this.ciAuthGeneration !== generation || verifiedAt >= expires) return unavailable;

    if (
      result.status === 202 &&
      expires - verifiedAt <= CI_AUTH_REFRESH_AHEAD_MS &&
      (!this.ciAuthLease || this.ciAuthLease.until <= verifiedAt)
    )
      return { ...result, refresh: this.claimCiAuthRefresh(record.fence, verifiedAt) };

    return result;
  }

  async setCiSubscription(subscription: CiSubscription, session: string, active: boolean) {
    if (this.ctx.id.name !== ciRepositoryName(subscription.repository) || !publicIdOf(session))
      throw new Error("Not a CI subscription for this repository");

    const key = `${session}:${subscription.id}`;
    const now = Date.now();

    return this.ctx.storage.transaction(async (tx) => {
      const index =
        (await tx.get<Record<string, { session: string; expires: number }>>(
          CI_SUBSCRIPTIONS_KEY,
        )) ?? {};

      let changed = false;

      for (const [id, value] of Object.entries(index)) {
        if (value.expires <= now) {
          delete index[id];
          changed = true;
        }
      }

      const current = index[key];
      const adding = active && subscription.deadlineAt > now;

      const accepted =
        !adding || current !== undefined || Object.keys(index).length < MAX_CI_SUBSCRIPTIONS;

      if (adding && accepted && current?.expires !== subscription.deadlineAt) {
        index[key] = { session, expires: subscription.deadlineAt };
        changed = true;
      } else if (!adding && current !== undefined) {
        delete index[key];
        changed = true;
      }

      if (changed) await tx.put(CI_SUBSCRIPTIONS_KEY, index);

      return accepted && (!active || adding);
    });
  }

  async ciSubscribers(repository: string) {
    if (this.ctx.id.name !== ciRepositoryName(repository))
      throw new Error("Not the CI routing object for this repository");

    const index =
      await this.ctx.storage.get<Record<string, { session: string; expires: number }>>(
        CI_SUBSCRIPTIONS_KEY,
      );

    const now = Date.now();

    return [
      ...new Set(
        Object.values(index ?? {}).flatMap(({ session, expires }) =>
          expires > now ? [session] : [],
        ),
      ),
    ].slice(0, MAX_CI_SUBSCRIPTIONS);
  }

  async accept(threadKey: string, event: GitHubDelivery): Promise<GitHubAcceptAnswer> {
    const delivery = Option.getOrUndefined(Schema.decodeUnknownOption(GitHubDeliverySchema)(event));

    if (delivery === undefined) return { error: "A GitHub delivery this build cannot read." };

    if (githubThreadKey(delivery) !== threadKey)
      return { error: "This delivery belongs to another thread." };

    const key = deliveryKey(delivery);
    const seenKey = `${SEEN_PREFIX}${key}`;

    const answer = await this.ctx.storage.transaction(async (tx) => {
      const seenAt = await tx.get<number>(seenKey);
      const stored = await tx.get<string>(THREAD_KEY);

      if (stored !== undefined && stored !== threadKey) return { mismatch: stored } as const;

      if (seenAt !== undefined) {
        if ((await tx.getAlarm()) === null) {
          const row = await tx.get<Pending>(pendingKey(key, seenAt));

          if (row !== undefined && row.blocked === undefined) await tx.setAlarm(Date.now());
        }

        return { accepted: true, duplicate: true } as const;
      }

      const at = Date.now();

      this.arrivalVersion += 1;
      this.checkedThrough = undefined;
      await tx.put({
        [seenKey]: at,
        [pendingKey(key, at)]: { thread: threadKey, delivery, at } satisfies Pending,
        ...(stored === undefined && { [THREAD_KEY]: threadKey }),
      });
      await tx.setAlarm(at);

      return { accepted: true, duplicate: false } as const;
    });

    if ("mismatch" in answer) {
      console.warn("github_inbox_thread_mismatch", {
        event: "github_inbox_thread_mismatch",
        expected: answer.mismatch,
        named: threadKey,
      });

      return { error: "This inbox belongs to another thread." };
    }

    if (!answer.duplicate) this.thread = threadKey;

    return answer;
  }

  async pending(threadKey: string, deliveryKey: string): Promise<GitHubPendingAnswer> {
    const raw = await this.ctx.storage.get(THREAD_KEY);
    const stored = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(raw));

    if (raw !== undefined && stored === undefined) return { pending: true };

    if (stored !== undefined && stored !== threadKey) return { pending: false, blocked: true };

    const at = await this.ctx.storage.get<number>(`${SEEN_PREFIX}${deliveryKey}`);

    if (at === undefined) return { pending: false };

    const key = pendingKey(deliveryKey, at);
    const read = await this.ctx.storage.get([`${TAKEN_PREFIX}${deliveryKey}`, key]);

    if (read.has(`${TAKEN_PREFIX}${deliveryKey}`)) return { pending: false };

    const row = Option.getOrUndefined(Schema.decodeUnknownOption(Pending)(read.get(key)));

    return row !== undefined && (row.blocked !== undefined || !matchesRow(threadKey, key, row))
      ? { pending: false, blocked: true }
      : { pending: true };
  }

  async alarm(): Promise<void> {
    const state = Option.getOrUndefined(
      Schema.decodeUnknownOption(Drain)(await this.ctx.storage.get(DRAIN_KEY)),
    );

    const { drained, after } = await this.drain(state?.after);

    if (drained) return;

    const pending = await this.ctx.storage.list<Pending>({ prefix: PENDING_PREFIX, limit: 1 });

    const oldest = [...pending.values()]
      .map((value) => Option.getOrUndefined(Schema.decodeUnknownOption(Pending)(value)))
      .find((row) => row !== undefined && row.blocked === undefined)?.at;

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

  private async drain(resume: string | undefined): Promise<{ drained: boolean; after?: string }> {
    let armed = false;
    let thread = this.thread;
    const arrivalVersion = this.arrivalVersion;
    let checkedPrefix = resume === undefined || resume === this.checkedThrough;
    let through = resume;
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

      if (!armed) {
        await this.ctx.storage.setAlarm(Date.now() + DRAIN_MAX_MS);

        if (thread === undefined) {
          thread = Option.getOrUndefined(
            Schema.decodeUnknownOption(Schema.String)(await this.ctx.storage.get(THREAD_KEY)),
          );
          this.thread = thread;
        }

        armed = true;
      }

      pages += 1;

      let found = 0;

      for (const [rowKey, value] of page.entries()) {
        const pending = Option.getOrUndefined(Schema.decodeUnknownOption(Pending)(value));

        if (pending === undefined) {
          checkedPrefix = false;

          if (!this.unreadable.has(rowKey)) {
            this.unreadable.add(rowKey);
            console.warn("github_inbox_unreadable", {
              event: "github_inbox_unreadable",
              key: rowKey,
            });
          }

          resume = rowKey;
          continue;
        }

        if (thread === undefined)
          return { drained: false, ...(resume !== undefined && { after: resume }) };

        if (!matchesRow(thread, rowKey, pending) || pending.blocked !== undefined) {
          resume = through = rowKey;
          continue;
        }

        found += 1;

        const answered = await this.deliver(pending);

        if (answered === "waiting")
          return { drained: false, ...(resume !== undefined && { after: resume }) };

        if (answered === "taken") {
          await this.ctx.storage.transaction(async (tx) => {
            await tx.put(`${TAKEN_PREFIX}${deliveryKey(pending.delivery)}`, Date.now());
            await tx.delete(rowKey);
          });
        } else {
          await this.ctx.storage.put(rowKey, { ...pending, blocked: answered } satisfies Pending);
        }

        resume = through = rowKey;
      }

      if (found > 0) break;
    }

    const drained = await this.ctx.storage.transaction(async (tx) => {
      const startAfter =
        checkedPrefix && this.arrivalVersion === arrivalVersion ? through : undefined;

      const left = await tx.list({
        prefix: PENDING_PREFIX,
        limit: 1,
        ...(startAfter !== undefined && { startAfter }),
      });

      if (left.size > 0 || this.arrivalVersion !== arrivalVersion) {
        if (!armed) await tx.setAlarm(Date.now() + DRAIN_MAX_MS);

        this.checkedThrough =
          this.arrivalVersion === arrivalVersion && startAfter === resume ? resume : undefined;

        return false;
      }

      await tx.delete(DRAIN_KEY);
      await tx.deleteAlarm();
      this.checkedThrough = undefined;

      return true;
    });

    return { drained, ...(resume !== undefined && { after: resume }) };
  }

  private async deliver(pending: Pending): Promise<DeliveryResult> {
    const owner = this.env.AGENT.getByName(OWNER);
    const key = pending.thread;
    let host: GitHubThreadHostAnswer | GitHubGetOrCreateAnswer;

    try {
      try {
        host = Option.getOrUndefined(
          Schema.decodeUnknownOption(GitHubGetOrCreateAnswer)(
            await owner.githubGetOrCreate(key, pending.delivery),
          ),
        ) ?? { error: "The owner answered a thread host this build cannot read." };
      } catch (error) {
        if (!(error instanceof TypeError && missingRpc(error))) throw error;

        host = Option.getOrUndefined(
          Schema.decodeUnknownOption(GitHubThreadHostAnswer)(
            await owner.githubThreadHost(key, pending.delivery),
          ),
        ) ?? { error: "The owner answered a thread host this build cannot read." };
      }
    } catch (error) {
      console.warn("github_inbox_host_failed", {
        event: "github_inbox_host_failed",
        ...details(error instanceof Error ? error : new Error(String(error))),
      });

      return "waiting";
    }

    if ("error" in host) {
      console.warn("github_inbox_host_refused", {
        event: "github_inbox_host_refused",
        error: host.error,
      });

      return "waiting";
    }

    if ("createError" in host) {
      console.warn("github_inbox_create_refused", {
        event: "github_inbox_create_refused",
        error: host.createError,
      });

      return "waiting";
    }

    if ("createFailure" in host) {
      console.warn("github_inbox_create_failed", {
        event: "github_inbox_create_failed",
        ...host.createFailure,
      });

      return "waiting";
    }

    if ("taken" in host) return "taken";

    if ("blocked" in host) return host.blocked;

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

        return "waiting";
      }

      if ("error" in created) {
        console.warn("github_inbox_create_refused", {
          event: "github_inbox_create_refused",
          error: created.error,
        });

        return "waiting";
      }

      publicId = created.publicId;
    }

    const result = await this.deliverToSession(publicId, pending.delivery);

    if (result !== "not-yet") return result;

    let repair: GitHubRepairThreadAnswer | undefined;

    try {
      repair = Option.getOrUndefined(
        Schema.decodeUnknownOption(GitHubRepairThreadAnswer)(
          await owner.githubRepairThread(key, publicId),
        ),
      );
    } catch {
      return "waiting";
    }

    if (repair === undefined || ("retry" in repair && !repair.retry)) return "waiting";

    const retry = await this.deliverToSession(publicId, pending.delivery);

    if (retry !== "not-yet") return retry;

    return "missing" in repair ? "missing-session" : "waiting";
  }

  private async deliverToSession(
    publicId: string,
    delivery: GitHubDelivery,
  ): Promise<DeliveryResult | "not-yet"> {
    const session = this.env.AGENT.getByName(`session-${publicId}`);

    let answer: unknown;

    try {
      answer = await session.githubDeliver(delivery);
    } catch (error) {
      console.warn("github_inbox_deliver_failed", {
        event: "github_inbox_deliver_failed",
        ...details(error instanceof Error ? error : new Error(String(error))),
      });

      return "waiting";
    }

    const delivered = Option.getOrUndefined(
      Schema.decodeUnknownOption(GitHubDeliverAnswerSchema)(answer),
    );

    if (delivered === undefined || "error" in delivered || "notYet" in delivered) {
      console.warn("github_inbox_deliver_waiting", {
        event: "github_inbox_deliver_waiting",
        ...(delivered !== undefined && "error" in delivered && { error: delivered.error }),
      });

      if (delivered !== undefined && "notYet" in delivered) return "not-yet";

      if (delivered !== undefined && "invalid" in delivered) return "invalid-thread";

      return "waiting";
    }

    return "taken";
  }

  private readonly unreadable = new Set<string>();
}

function missingRpc(error: TypeError): boolean {
  return (
    error.message.includes("githubGetOrCreate") &&
    (error.message.includes("does not implement the method") ||
      error.message.includes('does not implement "'))
  );
}

function details(error: Error) {
  return { name: error.name, message: error.message };
}
