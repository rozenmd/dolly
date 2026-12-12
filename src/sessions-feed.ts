import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  LiveDoc,
  type ConversationId,
  type Harness,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import type { SavedSession } from "./session-contracts";
import { exceptionDetails } from "./diagnostics";
import { liveStepKey, sessionActivity } from "./session-activity";
import { SignInGuard, signInFields, socketTags } from "./socket-sign-in";

/** Hibernation tag for sidebar sockets, apart from the per-session transcript streams. */
const TAG = "sessions";

/** A single activity line the feed can update without rebuilding the list. */
export type ActivityChange = { id: string; activity?: string | undefined };

/** What the owner object announces: a version, and optionally the full rows or activity lines that moved. */
export type SessionsAnnouncement = {
  version: number;
  previous: number;
  /**
   * For full rows, the corresponding canonical conversation IDs (rows themselves carry public IDs).
   * A session that runs in its own object has no conversation ID here: its row and activity line are
   * keyed by its public id (`SessionFacts`, session-facts.ts), and owner publishes them through
   * `sessionsVersionBump` with the projection they push — never through `changed()`, which would mark
   * a public id dirty for a rebuild this object cannot do, and never by watching it: its own object
   * owns its live doc, so the feed only ever relays what it pushed.
   */
  ids?: readonly string[] | undefined;
  rows?: readonly SavedSession[] | undefined;
  activity?: readonly ActivityChange[] | undefined;
};

/** A coalesced batch waiting for the trailing edge. */
type Pending = {
  version: number;
  previous: number;
  activity: Map<string, string | undefined>;
  rows: Map<string, SavedSession>;
  structural: boolean;
};

/** Statuses that show a session as running in the list (session-list.ts). */
const LIVE = new Set(["running", "waiting", "sleeping"]);

/** Canonical IDs with foreground work that contributes to the list's running flag. */
function liveConversations(graph: TaskGraph) {
  const live = new Map<string, ConversationId>();

  for (const task of Object.values(graph.tasks))
    if (!task.background && LIVE.has(task.state.status))
      live.set(String(task.conversationId), task.conversationId);

  return live;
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
  /** Absent until a redacted read succeeds; an own undefined means a known empty line. */
  text?: string | undefined;
};

/**
 * Tells open sidebars that the session list changed. Every write that can change a list row goes
 * through Agent.sessionsChanged, which bumps the version and calls announce(). This class owns the
 * socket side: it coalesces announcements (leading edge plus a guaranteed trailing edge) and sends
 * complete rows or activity-only changes as a delta; unknown changes tell the sidebar to refetch.
 *
 * Sockets hibernate, so an idle tab does not keep the Durable Object awake. Running dots follow the
 * task graph, watched only while a sidebar listens. Each busy session's live doc is watched too:
 * when its step may have moved (session-activity.ts liveStepKey), its activity is checked and, if
 * the text changed, sent in the next activity delta.
 */
export class SessionsFeed {
  private graph?: AbortController | undefined;
  private checking = false;
  private readonly watched = new Map<string, Watched>();
  private readonly dirty = new Set<string>();
  private activityTimer?: ReturnType<typeof setTimeout> | undefined;
  private lastCheckedAt = 0;
  private pending?: Pending | undefined;
  private trailing?: ReturnType<typeof setTimeout> | undefined;
  private lastAnnouncedAt = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    /** The send-side sign-in guard of the object hosting this feed (socket-sign-in.ts). */
    private readonly signIns: SignInGuard,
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
    /** Foreground live-set transitions, keyed by canonical conversation ID. */
    private readonly runningChanged: (ids: readonly string[]) => void,
  ) {}

  /**
   * Take one sidebar socket. `sid` is the sign-in the Worker registered it for: it is a
   * hibernation tag, so a sign-out finds this socket with a tag lookup, and an attachment field, so
   * the send-side guard knows when this sign-in was last confirmed. A request that reached this
   * object without one (an older Worker during a deploy) is accepted as before, untagged.
   */
  accept(sid?: string, devSeed = false) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, socketTags(TAG, sid));
    server.serializeAttachment(signInFields({}, sid, Date.now(), devSeed));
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

    // Activity checks compare against what a tab actually received, not just the last activity
    // check. A row can publish an intermediate step (or clear) inside the throttled window.
    for (const [i, row] of change.rows?.entries() ?? []) {
      const key = change.ids?.[i] ?? row.id;
      const entry = this.watched.get(key);

      if (!entry) continue;
      entry.text = row.activity;

      // An older read, including an in-flight alias lookup, cannot overwrite this observation.
      if (this.checking) this.activityMoved(key);
    }

    const now = Date.now();

    const batch = (this.pending ??= {
      version: change.version,
      previous: change.previous,
      activity: new Map(),
      rows: new Map(),
      structural: false,
    });

    batch.version = change.version;

    if (!change.rows?.length && !change.activity?.length) {
      batch.structural = true;
      batch.rows.clear();
      batch.activity.clear();
    } else if (!batch.structural) {
      for (const row of change.rows ?? []) {
        batch.activity.delete(row.id);
        batch.rows.set(row.id, row);
      }

      for (const { id, activity } of change.activity ?? []) {
        const row = batch.rows.get(id);

        if (row) batch.rows.set(id, { ...row, activity });
        else batch.activity.set(id, activity);
      }
    }

    if (this.lastAnnouncedAt === 0 || now - this.lastAnnouncedAt >= ANNOUNCE_WINDOW_MS) {
      clearTimeout(this.trailing);
      this.trailing = undefined;
      this.flush();

      return;
    }

    if (!this.trailing) {
      const wait = Math.max(0, this.lastAnnouncedAt + ANNOUNCE_WINDOW_MS - now);

      this.trailing = setTimeout(() => {
        this.trailing = undefined;
        this.flush();
      }, wait);
    }
  }

  /** Watch the task graph while a sidebar listens, including after the object wakes from hibernation. */
  resume() {
    if (this.graph || !this.listening()) return;

    const graph = (this.graph = new AbortController());
    void this.watchGraph(graph.signal)
      .catch((error) => {
        if (!graph.signal.aborted)
          console.warn("sessions_feed_graph_failed", exceptionDetails(error));
      })
      .finally(() => {
        if (this.graph === graph) this.stopWatching();
      });
  }

  /** A sidebar socket closed; stop the graph watch with the last one. */
  closed(socket: WebSocket) {
    if (this.ctx.getWebSockets(TAG).some((open) => open !== socket)) return;

    this.clearTrailing();
    this.stopWatching();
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

  private flush() {
    const batch = this.pending;
    this.pending = undefined;

    if (!batch) return;
    this.lastAnnouncedAt = Date.now();

    const activity = [...batch.activity].map(([id, activity]) => ({ id, activity }));

    const body = JSON.stringify({
      type: "sessions",
      version: batch.version,
      ...(!batch.structural && { previous: batch.previous }),
      ...(batch.rows.size > 0 && { rows: [...batch.rows.values()] }),
      // Old clients understand only `sessions`. They must refetch, not apply a partial batch.
      ...(activity.length > 0 &&
        (batch.rows.size ? { activities: activity } : { sessions: activity })),
    });

    // Through the guard: a frame only reaches a socket whose sign-in this object confirmed inside
    // the re-check window (a revoked one is closed here instead, with the feed's last frame).
    this.signIns.send(this.ctx.getWebSockets(TAG), body, { frame: true });
  }

  listening() {
    return this.ctx.getWebSockets(TAG).length > 0;
  }

  private stopWatching() {
    this.graph?.abort();
    this.graph = undefined;

    for (const key of this.watched.keys()) this.unwatch(key);
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
  }

  private async watchGraph(signal: AbortSignal) {
    const watch = await this.harness().watchTaskGraph(withAbortSignal(signal, BACKGROUND_CONTEXT));

    if (signal.aborted) return;
    let live = liveConversations(watch.value);
    this.watchBusy(live);

    watch.start(async (call) => {
      if (call.kind !== "value" || signal.aborted) return;
      const next = liveConversations(call.value);
      const ids = [...live.keys()].filter((key) => !next.has(key));

      for (const key of next.keys()) if (!live.has(key)) ids.push(key);
      live = next;
      this.watchBusy(next);

      if (ids.length) this.runningChanged(ids);
    });

    await watch.closed;
  }

  /** Watch the live docs of sessions that became busy, and stop those that settled. */
  private watchBusy(busy: Map<string, ConversationId>) {
    for (const key of this.watched.keys()) if (!busy.has(key)) this.unwatch(key);

    for (const [key, id] of busy) if (!this.watched.has(key)) void this.watchLive(key, id);
  }

  private async watchLive(key: string, id: ConversationId) {
    const entry: Watched = { id, stop: () => {} };
    this.watched.set(key, entry);

    const watch = await this.harness()
      .watchDoc(LiveDoc, id, BACKGROUND_CONTEXT)
      .catch(() => undefined);

    if (!watch) {
      if (this.watched.get(key) === entry) this.unwatch(key);

      return;
    }

    if (this.watched.get(key) !== entry) {
      void watch.stop();

      return;
    }

    entry.stop = () => void watch.stop();
    entry.key = liveStepKey(watch.value);

    // Learn the baseline without a broadcast. A slow initial read must not overwrite a
    // later step, including when a conversation settles and starts another watch.
    let moved = false;
    const current = () => !moved && this.watched.get(key) === entry;
    void this.secrets()
      .then((secrets) => (current() ? sessionActivity(this.harness(), id, secrets) : undefined))
      .then((text) => {
        if (current() && !("text" in entry)) entry.text = text;
      })
      .catch(() => {});

    watch.start(async (call) => {
      if (call.kind !== "value" || this.watched.get(key) !== entry) return;

      const next = liveStepKey(call.value);

      if (next === entry.key) return;
      moved = true;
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
    this.scheduleActivity();
  }

  private scheduleActivity() {
    if (this.checking || this.activityTimer || !this.dirty.size) return;

    const wait = Math.max(0, this.lastCheckedAt + ACTIVITY_THROTTLE_MS - Date.now());

    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      this.checking = true;
      void this.checkActivity().finally(() => {
        this.checking = false;
        this.scheduleActivity();
      });
    }, wait);
  }

  private async checkActivity() {
    this.lastCheckedAt = Date.now();

    const moved = [...this.dirty].flatMap((key) => {
      const entry = this.watched.get(key);

      return entry ? [entry] : [];
    });

    this.dirty.clear();

    // This text now goes over the socket and into the browser's list cache, so it needs the same
    // credential redaction as GET /api/sessions. If the secrets cannot be loaded, announce a
    // version-only change rather than an unredacted line.
    const secrets = await this.secrets().catch(() => undefined);

    const current = (entry: Watched) => {
      const key = String(entry.id);

      return this.watched.get(key) === entry && !this.dirty.has(key);
    };

    if (!secrets) {
      if (moved.some(current)) this.changed();

      return;
    }

    const reads = await Promise.all(
      moved.map(async (entry) => {
        if (!current(entry)) return undefined;

        try {
          const text = await sessionActivity(this.harness(), entry.id, secrets);

          // A successful read of undefined clears the cached line. A failed read never does.
          if (!("text" in entry) || entry.text !== text) return { entry, text };
        } catch {
          // Leave the previous line alone until another step moves.
        }

        return undefined;
      }),
    );

    const changes = reads.flatMap((read) => (read && current(read.entry) ? [read] : []));

    if (!changes.length) return;

    const publicIds = await this.publicIds(changes.map(({ entry }) => String(entry.id))).catch(
      () => undefined,
    );

    const active = changes.filter(({ entry }) => current(entry));

    if (!active.length) return;

    if (!publicIds) {
      this.changed();

      return;
    }

    const activity = active.map(({ entry, text }) => {
      entry.text = text;
      const key = String(entry.id);

      return { id: publicIds.get(key) ?? key, activity: text };
    });

    this.changed(
      activity.map(({ id }) => id),
      activity,
    );
  }
}
