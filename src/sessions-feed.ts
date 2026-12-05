import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  LiveDoc,
  type ConversationId,
  type Harness,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import { exceptionDetails } from "./diagnostics";
import { liveStepKey, sessionActivity } from "./session-activity";

/** Hibernation tag for sidebar sockets, apart from the per-session transcript streams. */
const TAG = "sessions";

/** A single activity line the feed can update without rebuilding the list. */
export type ActivityChange = { id: string; activity?: string | undefined };

/** What the owner object announces: a version, and optionally the activity rows that moved. */
export type SessionsAnnouncement = {
  version: number;
  previous: number;
  ids?: readonly string[] | undefined;
  activity?: readonly ActivityChange[] | undefined;
};

/** A coalesced batch waiting for the trailing edge. */
type Pending = {
  version: number;
  previous: number;
  activity: Map<string, string | undefined>;
  structural: boolean;
};

/** Statuses that show a session as running in the list (session-list.ts). */
const LIVE = new Set(["running", "waiting", "sleeping"]);

/** Conversations with live, non-background work, as one comparable key. */
function liveConversations(graph: TaskGraph) {
  const live = new Set<string>();

  for (const task of Object.values(graph.tasks))
    if (!task.background && LIVE.has(task.state.status)) live.add(String(task.conversationId));

  return [...live].sort().join(",");
}

/** Conversations with any non-background task, whose live doc the feed watches for activity. */
function busyConversations(graph: TaskGraph) {
  const busy = new Map<string, ConversationId>();

  for (const task of Object.values(graph.tasks))
    if (!task.background) busy.set(String(task.conversationId), task.conversationId);

  return busy;
}

/** At most one activity check in this window, for all sessions together. */
export const ACTIVITY_THROTTLE_MS = 2_000;

/** Announcements are coalesced to at most one per second. */
const ANNOUNCE_WINDOW_MS = 1_000;

/** A busy session's live doc watch and the activity last seen for it. */
type Watched = {
  id: ConversationId;
  stop: () => void;
  key?: string;
  text?: string | undefined;
};

/**
 * Tells open sidebars that the session list changed. Every write that can change a list row goes
 * through Agent.sessionsChanged, which bumps the version and calls announce(). This class owns the
 * socket side: it coalesces announcements (leading edge plus a guaranteed trailing edge) and sends
 * activity-only changes as a small delta, so a running dot or a new row still shows within about a
 * second without every sidebar rebuilding the whole list.
 *
 * Sockets hibernate, so an idle tab does not keep the Durable Object awake. Running dots follow the
 * task graph, watched only while a sidebar listens. Each busy session's live doc is watched too:
 * when its step may have moved (session-activity.ts liveStepKey), its activity is checked and, if
 * the text changed, sent in the next activity delta.
 */
export class SessionsFeed {
  private graph?: Promise<void>;
  private stopGraph?: () => Promise<void>;
  private readonly watched = new Map<string, Watched>();
  private readonly dirty = new Set<string>();
  private activityTimer?: ReturnType<typeof setTimeout> | undefined;
  private activityAnnounced = 0;
  private pending?: Pending | undefined;
  private trailing?: ReturnType<typeof setTimeout> | undefined;
  private lastAnnouncedAt = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly harness: () => Harness,
    /** Agent.sessionsChanged: the one place that increments the version. */
    private readonly changed: (
      ids?: readonly string[],
      activity?: readonly ActivityChange[],
    ) => void,
    /** The same secrets buildSessions redacts titles, statuses and activity against. */
    private readonly secrets: () => Promise<readonly string[]>,
    /** The public sidebar IDs listSessions uses, keyed by canonical conversation ID. */
    private readonly publicIds: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>,
  ) {}

  accept() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [TAG]);
    this.resume();

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Send a version to every sidebar. Leading edge is immediate; changes while the one-second window
   * is open are folded into one trailing message, so the latest version always gets out.
   */
  announce(change: SessionsAnnouncement) {
    if (!this.listening()) {
      this.clearTrailing();

      return;
    }

    const now = Date.now();

    // A first change is immediate; later ones wait for the end of the window.
    if (
      !this.pending &&
      (this.lastAnnouncedAt === 0 || now - this.lastAnnouncedAt >= ANNOUNCE_WINDOW_MS)
    ) {
      this.send(change);

      return;
    }

    const pending = (this.pending ??= {
      version: change.version,
      previous: change.previous,
      activity: new Map(),
      structural: false,
    });

    pending.version = change.version;

    if (change.activity?.length) {
      for (const item of change.activity) pending.activity.set(item.id, item.activity);
    } else {
      // Any unknown/structural change wins over a delta: a plain version makes each client refetch.
      pending.structural = true;
      pending.activity.clear();
    }

    if (pending.structural) pending.previous = Math.min(pending.previous, change.previous);

    if (!this.trailing) {
      const wait = Math.max(0, this.lastAnnouncedAt + ANNOUNCE_WINDOW_MS - now);

      this.trailing = setTimeout(() => {
        this.trailing = undefined;
        const next = this.pending;
        this.pending = undefined;

        if (!next) return;

        this.send({
          version: next.version,
          previous: next.previous,
          // A structural change makes this a version-only message even if more activity landed
          // while the window was open: applying a delta from before the structural change would
          // hide it until some later write.
          ...(next.activity.size &&
            !next.structural && {
              activity: [...next.activity].map(([id, activity]) => ({
                id,
                ...(activity !== undefined && { activity }),
              })),
            }),
        });
      }, wait);
    }
  }

  /** Watch the task graph while a sidebar listens, including after the object wakes from hibernation. */
  resume() {
    if (this.graph || !this.listening()) return;

    this.graph = this.watchGraph()
      .catch((error) => console.warn("sessions_feed_graph_failed", exceptionDetails(error)))
      .finally(() => {
        this.graph = undefined;
        this.stopGraph = undefined;
      });
  }

  /** A sidebar socket closed; stop the graph watch with the last one. */
  closed(socket: WebSocket) {
    if (this.ctx.getWebSockets(TAG).some((open) => open !== socket)) return;

    this.clearTrailing();
    void this.stopGraph?.();
  }

  isFeed(socket: WebSocket) {
    return this.ctx.getTags(socket).includes(TAG);
  }

  private clearTrailing() {
    this.pending = undefined;
    clearTimeout(this.trailing);
    this.trailing = undefined;
    this.lastAnnouncedAt = 0;
  }

  private send(change: SessionsAnnouncement) {
    this.lastAnnouncedAt = Date.now();

    const message = change.activity?.length
      ? {
          type: "sessions" as const,
          version: change.version,
          previous: change.previous,
          sessions: change.activity,
        }
      : { type: "sessions" as const, version: change.version };

    const body = JSON.stringify(message);

    for (const socket of this.ctx.getWebSockets(TAG)) {
      try {
        socket.send(body);
      } catch {
        // A socket closing as we send; its close handler cleans up.
      }
    }
  }

  private listening() {
    return this.ctx.getWebSockets(TAG).length > 0;
  }

  private async watchGraph() {
    const watch = await this.harness().watchTaskGraph(BACKGROUND_CONTEXT);
    this.stopGraph = async () => {
      await watch.stop();
    };

    let live = liveConversations(watch.value);
    this.watchBusy(busyConversations(watch.value));

    watch.start(async (call) => {
      if (call.kind !== "value") return;

      if (!this.listening()) {
        void watch.stop();

        return;
      }

      const next = liveConversations(call.value);
      this.watchBusy(busyConversations(call.value));

      if (next === live) return;
      live = next;
      this.changed();
    });

    try {
      await watch.closed;
    } finally {
      for (const key of this.watched.keys()) this.unwatch(key);
      clearTimeout(this.activityTimer);
      clearTimeout(this.trailing);
      this.activityTimer = undefined;
      this.trailing = undefined;
      this.pending = undefined;
    }
  }

  /** Watch the live docs of sessions that became busy, and stop those that settled. */
  private watchBusy(busy: Map<string, ConversationId>) {
    for (const key of this.watched.keys()) if (!busy.has(key)) this.unwatch(key);

    for (const [key, id] of busy) if (!this.watched.has(key)) void this.watchLive(key, id);
  }

  private async watchLive(key: string, id: ConversationId) {
    let stopped = false;

    const entry: Watched = {
      id,
      stop: () => {
        stopped = true;
      },
    };

    this.watched.set(key, entry);

    // What the list already shows when it starts, learned without an announcement.
    void sessionActivity(this.harness(), id, [])
      .then((text) => {
        entry.text = text;
      })
      .catch(() => {});

    const watch = await this.harness()
      .watchDoc(LiveDoc, id, BACKGROUND_CONTEXT)
      .catch(() => undefined);

    if (!watch) return;

    if (stopped || this.watched.get(key) !== entry) {
      void watch.stop();

      return;
    }

    entry.stop = () => void watch.stop();
    entry.key = liveStepKey(watch.value);

    watch.start(async (call) => {
      if (call.kind !== "value" || this.watched.get(key) !== entry) return;

      const next = liveStepKey(call.value);

      if (next === entry.key) return;
      entry.key = next;
      this.activityMoved(key);
    });
  }

  private unwatch(key: string) {
    this.watched.get(key)?.stop();
    this.watched.delete(key);
    this.dirty.delete(key);
  }

  /** A session's step may have moved: check it with the others in the next feed-wide window. */
  private activityMoved(key: string) {
    this.dirty.add(key);

    if (this.activityTimer) return;

    const wait = Math.max(0, this.activityAnnounced + ACTIVITY_THROTTLE_MS - Date.now());

    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      void this.checkActivity();
    }, wait);
  }

  private async checkActivity() {
    const moved = [...this.dirty].flatMap((key) => {
      const entry = this.watched.get(key);

      return entry ? [entry] : [];
    });

    this.dirty.clear();

    // This text now goes over the socket and into the browser's list cache, so it needs the same
    // credential redaction as GET /api/sessions. If the secrets cannot be loaded, announce a
    // version-only change rather than an unredacted line.
    const secrets = await this.secrets().catch(() => undefined);

    if (!secrets) {
      this.changed();

      return;
    }

    const changes = await Promise.all(
      moved.map(async (entry) => {
        // Never fall back to entry.text on a read error: its initial value was compared before
        // the secrets were available and may not be redacted.
        const text = await sessionActivity(this.harness(), entry.id, secrets).catch(
          () => undefined,
        );

        if (text === undefined || text === entry.text) return undefined;
        entry.text = text;

        return { id: String(entry.id), activity: text };
      }),
    );

    const activity = changes.filter((change) => change !== undefined);

    if (!activity.length) return;

    const publicIds = await this.publicIds(activity.map((change) => change.id)).catch(
      () => undefined,
    );

    if (!publicIds) {
      this.changed();

      return;
    }

    const publicActivity = activity.map((change) => ({
      ...change,
      id: publicIds.get(change.id) ?? change.id,
    }));

    this.activityAnnounced = Date.now();
    this.changed(
      publicActivity.map((change) => change.id),
      publicActivity,
    );
  }
}
