import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import { GitHubDeliverySchema, githubThreadKey } from "./github-inbox";
import { deliveryKey, type GitHubDelivery } from "./github-webhook";

/**
 * The GitHub inbox: one durable object per thread, the durable acceptance point for a delivery.
 *
 * `owner` verifies a webhook, routes it from its own `GitHubThreads` record and hands an
 * object-hosted (or brand new) thread's delivery here before it answers GitHub anything. This
 * object stores it in ONE transaction and answers only after that commit, so a 202 means the
 * delivery is on disk in an object whose alarm will keep trying until it is delivered - GitHub's
 * own retry is no longer what a delivery depends on (it does not retry a webhook that got a 503).
 *
 * It owns everything about the retry, so `owner` writes nothing per delivery and retries nothing:
 *
 * - `pending:<at>:<deliveryKey>` is one undelivered delivery, oldest first by its own key, so a
 *   drain takes them in arrival order without sorting the page;
 * - `seen:<deliveryKey>` is the dedupe authority: written in the same transaction as `pending`, kept
 *   FOR EVER (no pruning - the audit's double run was a count-bounded window), so a redelivery of
 *   any age is answered without a second task, and a delivery that was taken long ago is still
 *   known to have been taken;
 * - `inbox:thread` is the readable thread key, so a name collision between two hashes surfaces as a
 *   refusal on the first delivery instead of one thread's deliveries landing in another's session;
 * - `inbox:drain` is the alarm's own bookkeeping: how many attempts in a row failed and when the
 *   next one is due, the two one-off "this delivery is stuck" logs, and where the last run stopped
 *   paging (`after`) so a run that stopped among records it cannot read resumes past them.
 *
 * The alarm drains on its own schedule - 5 s doubling to a 15 min ceiling, and a 6 h ceiling once a
 * delivery has waited a day - and NEVER drops one: a delivery that cannot be delivered stays
 * pending and is retried until it is, so the only way it is lost is the object's own storage being
 * lost (a platform event), which is the same class as `owner` losing its storage.
 */

/** The owner object's name: the one control plane, as `Agent`'s own role derivation spells it. */
const OWNER = "owner";

/** One undelivered delivery. The key carries its arrival time, so a page is already in order. */
const PENDING_PREFIX = "pending:";

/** The dedupe authority: one key per delivery ever accepted, kept for ever. */
const SEEN_PREFIX = "seen:";

/** The deliveries this inbox has handed to a session: `pending` without `taken` is still waiting. */
const TAKEN_PREFIX = "taken:";

/** The readable thread key this inbox belongs to. */
const THREAD_KEY = "inbox:thread";

/** The alarm's own bookkeeping. */
const DRAIN_KEY = "inbox:drain";

/** How many deliveries one alarm run takes before it re-arms itself. */
const PENDING_PER_DRAIN = 10;

/** Pages one drain run may read while skipping records it cannot read. */
const PAGES_PER_DRAIN = 5;

/** The first retry delay: 5 s, doubling. */
const DRAIN_FIRST_MS = 5_000;

/** The fast ceiling: 15 minutes. */
const DRAIN_MAX_MS = 15 * 60_000;

/** After a delivery has waited a day, the ceiling becomes 6 hours. */
const DRAIN_SLOW_MS = 6 * 60 * 60_000;

/** How long a delivery waits before the drain slows down. */
const DRAIN_SLOW_AFTER_MS = 24 * 60 * 60_000;

/** When the first "stuck" log is written, and when the second. */
const STUCK_LOG_MS = 24 * 60 * 60_000;
const STUCK_WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * The object name one thread's inbox answers to: a hash of the thread key, so a repository name
 * never reaches a Durable Object name (which is logged, and which an operator reads).
 *
 * Two FNV-1a lanes over the key, rendered as 32 hex characters: short, stable, and cheap. It is not
 * a cryptographic hash - nothing here is a secret - and a collision is not silent: the first
 * delivery stores the readable key (`inbox:thread`) and every later one is refused if it differs.
 */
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

/** One delivery waiting for its session: the whole event, and when it was accepted. */
const Pending = Schema.Struct({
  thread: Schema.String,
  delivery: GitHubDeliverySchema,
  at: Schema.Number,
});

type Pending = typeof Pending.Type;

/** What the drain remembers between alarm runs. */
const Drain = Schema.Struct({
  attempts: Schema.Number,
  nextAt: Schema.Number,
  stuckAt: Schema.optional(Schema.Number),
  weekAt: Schema.optional(Schema.Number),
  /** Where the last run stopped paging: the next run resumes past it, so bad records never block. */
  after: Schema.optional(Schema.String),
});

type Drain = typeof Drain.Type;

/** What `accept` answers `owner`: stored, already known, or a refusal this build can read. */
export const GitHubAcceptAnswer = Schema.Union([
  Schema.Struct({ accepted: Schema.Literal(true), duplicate: Schema.Boolean }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubAcceptAnswer = typeof GitHubAcceptAnswer.Type;

/** What `pending` answers `owner`: the delivery is still waiting in this inbox, or it is not. */
export const GitHubPendingAnswer = Schema.Struct({ pending: Schema.Boolean });

export type GitHubPendingAnswer = typeof GitHubPendingAnswer.Type;

/**
 * What `owner.githubThreadHost` answers this object: the session that hosts the thread, `{ none }`
 * for a thread that has no session yet (the drain then asks `owner.githubCreateFor`), or a refusal
 * this build retries. A thread `owner` hosts is refused here rather than delivered: `owner` only
 * hands over a delivery for a thread its own record does not host, so that answer means a record
 * was rewritten under a pending delivery, and the safe move is to keep it and log it.
 */
export const GitHubThreadHostAnswer = Schema.Union([
  Schema.Struct({ publicId: Schema.String }),
  Schema.Struct({ none: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubThreadHostAnswer = typeof GitHubThreadHostAnswer.Type;

/** What `owner.githubCreateFor` answers: the session it created for the thread, or why not. */
export const GitHubCreateForAnswer = Schema.Union([
  Schema.Struct({ publicId: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubCreateForAnswer = typeof GitHubCreateForAnswer.Type;

/** What `session.githubDeliver` answers, as this object reads it: the task, not yet, or a refusal. */
const DeliverAnswer = Schema.Union([
  Schema.Struct({ task: Schema.String }),
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export class GitHubInbox extends DurableObject<Env> {
  /**
   * Take one delivery: one transaction writes `pending`, the for-ever `seen` entry, and arms the
   * alarm. Idempotent on the delivery's own key, so a repeated hand-over (an answer `owner` lost, a
   * redelivery) answers `duplicate` and stores nothing.
   *
   * The caller is `owner` (the only object that holds a verified delivery); the delivery is decoded
   * here as well, and its thread key is checked against `threadKey`, so a call that names another
   * thread stores nothing. RPC carries no caller identity, which is why the name of the thread is
   * verified rather than the caller's.
   */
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
      if ((await tx.get(seenKey)) !== undefined) return true;

      const at = Date.now();
      const pendingKey = `${PENDING_PREFIX}${String(at).padStart(15, "0")}:${key}`;

      await tx.put({
        [seenKey]: at,
        [pendingKey]: { thread: threadKey, delivery, at } satisfies Pending,
        ...(stored === undefined && { [THREAD_KEY]: threadKey }),
      });

      return false;
    });

    // Armed after the commit, not inside it: an alarm set before the write could run against an
    // empty inbox (a wasted wake), and one that fails here is set again by the next accept.
    if (!duplicate) await this.ctx.storage.setAlarm(Date.now());

    return { accepted: true, duplicate };
  }

  /**
   * Whether this inbox still holds `deliveryKey` for `threadKey`: the review join's question, asked
   * by `owner` about a previous review that lives in an object of its own. `pending: true` is the
   * safe answer for a delivery this inbox never accepted, and for an inbox that belongs to another
   * thread (which cannot happen without a hash collision, and is then not this thread's delivery).
   */
  async pending(threadKey: string, deliveryKey: string): Promise<GitHubPendingAnswer> {
    const stored = await this.ctx.storage.get<string>(THREAD_KEY);

    if (stored !== undefined && stored !== threadKey) return { pending: true };

    // A delivery this inbox never accepted is not waiting here: it was taken before the inbox
    // existed (an older build's receipt), or it belongs to another thread. Only a delivery that was
    // accepted and not yet taken is pending - `seen` is written in the same transaction as
    // `pending`, so there is no window in which an accepted delivery looks unknown.
    if ((await this.ctx.storage.get(`${SEEN_PREFIX}${deliveryKey}`)) === undefined)
      return { pending: false };

    return { pending: (await this.ctx.storage.get(`${TAKEN_PREFIX}${deliveryKey}`)) === undefined };
  }

  /**
   * The drain: take the oldest pending delivery, ask `owner` where its thread lives, deliver it
   * there, and delete it only once the session took it.
   *
   * A step that fails - `owner` unreachable, an answer this build cannot read, `{ error }`, a
   * session that is not begun yet - stops the run in arrival order and re-arms the alarm with the
   * backoff, keeping the delivery. Nothing here ends a delivery: the pending entry is the retry, and
   * the session's own task is the dedupe beyond it (`githubDeliver` answers a redelivery with the
   * task it already started).
   */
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

    // Jittered by up to a fifth, so a fleet of stuck inboxes does not wake in lockstep.
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));

    // The resume point the run left behind travels with the backoff: it is the only record of how
    // far an earlier run already looked, and this put replaces the whole value, so a cursor left out
    // here is a cursor lost - which is what a run that stops among unreadable records depends on.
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

  /**
   * One drain run: `drained` when every pending delivery was taken (nothing left to retry), and
   * `after` where a later run resumes - the last key this run resolved, skipped as unreadable or
   * taken, and `undefined` once it looked past the end of the list. `alarm()` writes that into its
   * own record, which is the only place it survives between runs.
   */
  private async drain(): Promise<{ drained: boolean; after?: string }> {
    // Page past skipped keys: a record this build cannot read is skipped for the run (logged once,
    // left byte for byte for the build that can read it) and the run resumes past it, so no number
    // of unreadable records can hide a readable delivery behind them.
    const state = Option.getOrUndefined(
      Schema.decodeUnknownOption(Drain)(await this.ctx.storage.get(DRAIN_KEY)),
    );

    // Where the next run starts: only a key this run resolved moves it, so a delivery that could not
    // be handed over is looked at again instead of being skipped, and an unreadable record is walked
    // past once per run rather than once per page.
    let resume = state?.after;
    let pages = 0;

    while (pages < PAGES_PER_DRAIN) {
      const range = resume === undefined ? {} : { startAfter: resume };

      const page = await this.ctx.storage.list<unknown>({
        prefix: PENDING_PREFIX,
        limit: PENDING_PER_DRAIN,
        ...range,
      });

      // Past the end: the cursor has done its job and goes with it, so a delivery that sorts before
      // it later is never skipped for ever.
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

          // Skipped for this run, and resolved for the resume point: leaving it in place keeps it for
          // the build that can read it without this one reading it on every run.
          resume = pendingKey;
          continue;
        }

        found += 1;

        const answered = await this.deliver(pending);

        if (!answered) return { drained: false, ...(resume !== undefined && { after: resume }) };

        // ONE transaction: the delivery stops being pending and becomes taken in the same commit, so
        // the join's question (`pending`) can never see a delivery that is neither waiting nor taken,
        // and a crash between the two writes is impossible.
        await this.ctx.storage.transaction(async (tx) => {
          await tx.put(`${TAKEN_PREFIX}${deliveryKey(pending.delivery)}`, Date.now());
          await tx.delete(pendingKey);
        });

        resume = pendingKey;
      }

      // Enough for this run: the rest waits for the next alarm, which starts past these keys.
      if (found > 0) break;
    }

    // Drained only when nothing is pending at all: one look, so a run that took everything answers
    // "drained" instead of spending another alarm run to find that out.
    const left = await this.ctx.storage.list({ prefix: PENDING_PREFIX, limit: 1 });

    if (left.size > 0) return { drained: false, ...(resume !== undefined && { after: resume }) };

    await this.ctx.storage.delete(DRAIN_KEY);

    return { drained: true };
  }

  /** Hand one pending delivery to the session that hosts its thread; false when it must be retried. */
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

  /** Pending keys this build could not read, so each is logged once per instance. */
  private readonly unreadable = new Set<string>();
}

/** An error's class and message, never its stack: this goes to a log, not to a client. */
function details(error: Error) {
  return { name: error.name, message: error.message };
}
