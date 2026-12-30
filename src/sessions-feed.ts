import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  LiveDoc,
  type ConversationId,
  type Harness,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import type { SavedSession } from "./session-contracts";
import { maskCopiedRow } from "./copied-session-title";
import { exceptionDetails } from "./diagnostics";
import { liveStepKey, sessionActivity } from "./session-activity";
import { SignInGuard, signInFields, socketTags } from "./socket-sign-in";

const TAG = "sessions";

export type ActivityChange = { id: string; activity?: string | undefined };

export type SessionsAnnouncement = {
  version: number;
  previous: number;

  ids?: readonly string[] | undefined;
  rows?: readonly SavedSession[] | undefined;
  activity?: readonly ActivityChange[] | undefined;
};

type Pending = {
  version: number;
  previous: number;
  activity: Map<string, string | undefined>;
  rows: Map<string, SavedSession>;
  structural: boolean;
};

const LIVE = new Set(["running", "waiting", "sleeping"]);

function liveConversations(graph: TaskGraph) {
  const live = new Map<string, ConversationId>();

  for (const task of Object.values(graph.tasks))
    if (!task.background && LIVE.has(task.state.status))
      live.set(String(task.conversationId), task.conversationId);

  return live;
}

export const ACTIVITY_THROTTLE_MS = 2_000;

const ANNOUNCE_WINDOW_MS = 1_000;

type Watched = {
  id: ConversationId;
  stop: () => void;
  key?: string;

  text?: string | undefined;
};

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
  private sending = Promise.resolve();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly signIns: SignInGuard,
    private readonly harness: () => Harness,

    private readonly changed: (
      ids?: readonly string[],
      activity?: readonly ActivityChange[],
    ) => void,

    private readonly secrets: () => Promise<readonly string[]>,

    private readonly publicIds: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>,

    private readonly runningChanged: (ids: readonly string[]) => void,

    private readonly isCopied: (id: string) => boolean,
  ) {}

  accept(sid?: string, devSeed = false) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, socketTags(TAG, sid));
    server.serializeAttachment(signInFields({}, sid, devSeed));
    this.resume();

    return new Response(null, { status: 101, webSocket: client });
  }

  announce(change: SessionsAnnouncement) {
    if (!this.listening()) {
      this.clearTrailing();

      return;
    }

    for (const [i, row] of change.rows?.entries() ?? []) {
      const key = change.ids?.[i] ?? row.id;
      const entry = this.watched.get(key);

      if (!entry) continue;
      entry.text = row.activity;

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

    this.sending = this.sending
      .then(() => this.sendBatch(batch))
      .catch((error) => console.warn("sessions_feed_send_failed", exceptionDetails(error)));
    this.ctx.waitUntil(this.sending);
  }

  private async sendBatch(batch: Pending) {
    if (!this.listening()) return;

    let rows = [...batch.rows.values()];

    if (rows.some((row) => this.isCopied(row.id))) {
      const secrets = await this.secrets().catch(() => undefined);

      if (secrets === undefined) {
        this.signIns.send(
          this.ctx.getWebSockets(TAG),
          JSON.stringify({ type: "sessions", version: batch.version }),
          { frame: true },
        );

        return;
      }

      rows = rows.map((row) => (this.isCopied(row.id) ? maskCopiedRow(row, secrets) : row));
    }

    const activity = [...batch.activity].map(([id, activity]) => ({ id, activity }));

    const body = JSON.stringify({
      type: "sessions",
      version: batch.version,
      ...(!batch.structural && { previous: batch.previous }),
      ...(rows.length > 0 && { rows }),

      ...(activity.length > 0 && (rows.length ? { activities: activity } : { sessions: activity })),
    });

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

          if (!("text" in entry) || entry.text !== text) return { entry, text };
        } catch {}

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
