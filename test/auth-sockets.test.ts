import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  evictDurableObject,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  SID_HEADER,
  SIGNED_OUT_ELSEWHERE,
  SOCKET_SIGNED_OUT,
  SOCKET_SIGNED_OUT_REASON,
} from "../src/auth-contract";
import { Agent } from "../src/agent";
import {
  beforeSocketCloseForTests,
  SOCKET_CLOSE_TIMEOUT_MS,
  socketCloseForTests,
} from "../src/auth";
import { DIRECTORY, Projects } from "../src/projects";
import { SID_RECHECK_MS, socketHostForTests, type SocketAttachment } from "../src/socket-sign-in";
import { sessionObjectNameOf } from "./session-id";
import { headers, signIn, signInBrowser, tokenHash } from "./session";
import { mockFetch } from "./titles";

/**
 * The socket half of sign-in, on the real objects and the real Worker: which sign-in a socket belongs
 * to, what a sign-out elsewhere does to it, and what happens to frames when `auth` cannot confirm a
 * sign-in any more.
 *
 * The three hosts are the three upgrades: the sidebar feed (`/api/events`), a session's event stream
 * (`/api/sessions/:id/events`, for a session `owner` hosts and for one in an object of its own) and
 * the tracker's feed (`/api/projects/events`). Every check below reads the objects' own hibernation
 * state — tags, attachments and the `auth` object's registrations — rather than a mock's idea of it.
 */

const worker = "https://worker";
const devices = `${worker}/api/auth/devices`;

/** The attachment every socket accepted for a sign-in carries (socket-sign-in.ts). */
const Stored = Schema.Struct({
  session: Schema.optional(Schema.String),
  sid: Schema.optional(Schema.String),
  checkedAt: Schema.optional(Schema.Finite),
  acceptedAt: Schema.optional(Schema.Finite),
});

/** A JWT-shaped credential, so a session that starts a turn has a provider to call. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(
  JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
    exp: 9_999_999_999,
  }),
)}.signature`;

/** The catalogue model every session here runs: an OpenAI one, answered by the fake provider. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_sockets",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_sockets", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_sockets",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** One client end of an accepted socket: the frames it got and how the server closed it. */
type Open = {
  readonly socket: WebSocket;
  readonly frames: string[];
  readonly closed: () => { code: number; reason: string } | undefined;
};

/** Open one WebSocket as a signed-in browser would, through the built Worker. */
async function open(
  path: string,
  cookie: string,
  extra: Record<string, string> = {},
): Promise<Open> {
  const response = await SELF.fetch(`${worker}${path}`, {
    headers: { Cookie: cookie, Upgrade: "websocket", Origin: worker, ...extra },
  });

  expect(response.status).toBe(101);

  const socket = response.webSocket;

  if (socket === null) throw new Error(`No WebSocket on the ${path} upgrade`);

  const frames: string[] = [];
  let closed: { code: number; reason: string } | undefined;

  socket.addEventListener("message", (event) => frames.push(String(event.data)));
  socket.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
  });
  socket.accept();

  return { socket, frames, closed: () => closed };
}

/** Pretend the re-check window has passed for one socket, so no test waits a minute. */
function age(socket: WebSocket) {
  const stored = Schema.decodeUnknownSync(Stored)(socket.deserializeAttachment());

  socket.serializeAttachment({ ...stored, checkedAt: Date.now() - SID_RECHECK_MS - 1_000 });
}

/** One object that hosts sockets, as these tests drive it. */
type Host = {
  /** What a failure message calls the object. */
  readonly name: string;
  /** The name `auth` registers and closes it by: `agent:<object>` / `projects:<object>`. */
  readonly hostName: string;
  /** The feed's own tag, beside the sign-in's. */
  readonly tag: string;
  /** The path a browser opens this host's socket on. */
  readonly path: string;
  /** Every socket this object holds for one sign-in, by tag. */
  readonly sockets: (sid: string) => Promise<number>;
  /** The sign-in tags and attachments of those sockets. */
  readonly tags: (sid: string) => Promise<{ tags: string[]; attachment: SocketAttachment }[]>;
  /** Pretend the re-check window passed for that sign-in's sockets. */
  readonly expire: (sid: string) => Promise<void>;
  /** Send one frame through the host's own path (what "still streaming" is measured with). */
  readonly frame: (cookie: string) => Promise<void>;
};

/** The sidebar feed, hosted by `owner`. */
function sessionsFeed(): Host {
  const stub = () => env.AGENT.getByName("owner");

  return {
    name: "owner's sidebar feed",
    hostName: "agent:owner",
    tag: "sessions",
    path: "/api/events",
    sockets: (sid) =>
      runInDurableObject(stub(), (_, state) => state.getWebSockets(`sid:${sid}`).length),
    tags: (sid) =>
      runInDurableObject(stub(), (_, state) =>
        state.getWebSockets(`sid:${sid}`).map((socket) => ({
          tags: state.getTags(socket),
          // SAFETY: every socket this build accepts carries the attachment `Stored` describes
          // (sessions-feed.ts and agent.ts write it), so the decode reads what was written.
          attachment: Schema.decodeUnknownSync(Stored)(socket.deserializeAttachment()),
        })),
      ),
    expire: (sid) =>
      runInDurableObject(stub(), (_, state) => {
        for (const socket of state.getWebSockets(`sid:${sid}`)) age(socket);
      }),
    frame: () =>
      runInDurableObject(stub(), (agent) => {
        agent["sessionsFeed"].announce({ previous: 0, version: Date.now() });
      }),
  };
}

/** One session's event stream, hosted by `owner` or by the session's own object. */
function stream(publicId: string, name: string, cookie: string): Host {
  const stub = () => env.AGENT.getByName(name);

  return {
    name: `${publicId} hosted by ${name}`,
    hostName: `agent:${name}`,
    tag: "stream",
    path: `/api/sessions/${publicId}/events`,
    sockets: (sid) =>
      runInDurableObject(stub(), (_, state) => state.getWebSockets(`sid:${sid}`).length),
    tags: (sid) =>
      runInDurableObject(stub(), (_, state) =>
        state.getWebSockets(`sid:${sid}`).map((socket) => ({
          tags: state.getTags(socket),
          // SAFETY: see `sessionsFeed`: agent.ts writes the attachment `Stored` describes.
          attachment: Schema.decodeUnknownSync(Stored)(socket.deserializeAttachment()),
        })),
      ),
    expire: (sid) =>
      runInDurableObject(stub(), (_, state) => {
        for (const socket of state.getWebSockets(`sid:${sid}`)) age(socket);
      }),
    // A transcript frame comes from the session's own write path, as a browser's turn does.
    frame: async () => {
      const sent = await SELF.fetch(`${worker}/api/sessions/${publicId}/messages`, {
        method: "POST",
        headers: { ...headers, Cookie: cookie, "content-type": "application/json" },
        body: JSON.stringify({ content: "another step", requestId: crypto.randomUUID() }),
      });

      expect(sent.status).toBe(202);
    },
  };
}

/** The tracker's feed, hosted by the directory object. */
function projectsFeed(): Host {
  const stub = () => env.PROJECTS.getByName(DIRECTORY);

  return {
    name: "the tracker's directory feed",
    hostName: `projects:${DIRECTORY}`,
    tag: "projects-feed",
    path: "/api/projects/events",
    sockets: (sid) =>
      runInDurableObject(stub(), (_, state) => state.getWebSockets(`sid:${sid}`).length),
    tags: (sid) =>
      runInDurableObject(stub(), (_, state) =>
        state.getWebSockets(`sid:${sid}`).map((socket) => ({
          tags: state.getTags(socket),
          // SAFETY: see `sessionsFeed`: projects.ts writes the attachment `Stored` describes.
          attachment: Schema.decodeUnknownSync(Stored)(socket.deserializeAttachment()),
        })),
      ),
    expire: (sid) =>
      runInDurableObject(stub(), (_, state) => {
        for (const socket of state.getWebSockets(`sid:${sid}`)) age(socket);
      }),
    frame: async () => {
      await stub().announceProjects({ codes: [] });
    },
  };
}

/** The `auth` object's registration for one sign-in: the hosts it believes hold a socket. */
type Registration = {
  hosts: string[];
  until: number;
  pending?: string[];
  attempts?: number;
  nextAt?: number;
};

/** That registration, or undefined once `auth` has dropped it. */
function registered(sid: string) {
  return runInDurableObject(env.AUTH.getByName("auth"), (_, state) =>
    state.storage.get<Registration>(`auth:sockets:${sid}`),
  );
}

/** Make one `auth` alarm pass due now, the way the clock reaching `nextAt` would. */
function dueNow(nextAt: number | undefined) {
  return new Date(nextAt ?? Date.now());
}

/** Count the `Auth` calls one test makes, and still ask the real object. */
function countChecks() {
  const calls: { sid: string; host: string }[] = [];

  socketHostForTests(async (workerEnv, host, sid) => {
    calls.push({ sid, host });

    return workerEnv.AUTH.getByName("auth").socketHost(Date.now(), sid, host);
  });

  return calls;
}

/** The sidebar feed's announcement is coalesced: wait for one frame rather than assert on timing. */
async function frames(socket: Open, count = 1) {
  await expect.poll(() => socket.frames.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(count);
}

/** This test's own sign-in, and a second browser's: two sign-ins held at once. */
let mine: { sid: string; cookie: string };
let other: { sid: string; cookie: string };

beforeEach(async () => {
  await reset();

  await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    }),
  );

  mockFetch(async () => answer("Noted"));

  mine = await signIn();
  other = await signInBrowser("another-browser-token");
});

afterEach(async () => {
  socketHostForTests();
  socketCloseForTests();
  beforeSocketCloseForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

/** A session `owner` hosts, and one it put in an object of its own. */
async function sessions() {
  const created = await SELF.fetch(`${worker}/api/sessions`, { method: "POST", headers });
  const hosted = await created.json<{ id: string }>();

  await env.AGENT.getByName("owner").setSessionObjects(false, undefined, { web: true });

  const homed = await env.AGENT.getByName("owner").createWebSession({
    model: MODEL,
    requestId: crypto.randomUUID(),
  });

  if ("error" in homed) throw new Error(`the web creation was refused: ${homed.error}`);

  return { hosted: hosted.id, homed: homed.publicId };
}

it("registers one socket per sign-in per host, and a second socket adds no registration", async () => {
  const { hosted, homed } = await sessions();

  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  const hosts = [
    sessionsFeed(),
    stream(hosted, "owner", mine.cookie),
    stream(homed, sessionObjectNameOf(homed), mine.cookie),
    projectsFeed(),
  ];

  for (const host of hosts) {
    const first = await open(host.path, mine.cookie);
    const second = await open(host.path, mine.cookie);

    try {
      // Both sockets belong to the one sign-in, tagged with the feed's own tag beside it.
      expect(await host.sockets(mine.sid)).toBe(2);

      const stored = await host.tags(mine.sid);

      for (const socket of stored) {
        expect(socket.tags).toContain(host.tag);
        expect(socket.tags).toContain(`sid:${mine.sid}`);
        expect(socket.attachment.sid).toBe(mine.sid);
        expect(socket.attachment.checkedAt).toBeGreaterThan(0);
      }

      // The host is registered once for this sign-in, whatever number of its sockets are open, and
      // the registration names the object the way `auth` closes it (agent:<name> / projects:<name>).
      const registration = await registered(mine.sid);

      expect(registration?.hosts.filter((name) => name === host.hostName)).toHaveLength(1);
    } finally {
      first.socket.close();
      second.socket.close();
    }
  }
});

it("signs one sign-in's sockets out with 4001 and leaves another sign-in streaming", async () => {
  const { hosted, homed } = await sessions();

  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  const hosts = [
    sessionsFeed(),
    stream(hosted, "owner", mine.cookie),
    stream(homed, sessionObjectNameOf(homed), mine.cookie),
    projectsFeed(),
  ];

  for (const [index, host] of hosts.entries()) {
    // One doomed browser per host: a revoked sign-in cannot open the next host's socket to check it.
    const doomedBrowser = await signInBrowser(`doomed-browser-${index}`);
    const doomed = await open(host.path, doomedBrowser.cookie);
    const survives = await open(host.path, other.cookie);

    try {
      const revoked = await SELF.fetch(`${devices}/${doomedBrowser.sid}`, {
        method: "DELETE",
        headers: { Cookie: other.cookie },
      });

      expect(revoked.status).toBe(200);

      // The host closes it through `auth`: the feed's last frame where the protocol has one, then
      // the sign-out code every `SID` socket gets.
      await expect
        .poll(() => doomed.closed(), { timeout: 5_000 })
        .toEqual({
          code: SOCKET_SIGNED_OUT,
          reason: SOCKET_SIGNED_OUT_REASON,
        });

      if (host.tag !== "stream")
        expect(doomed.frames.at(-1)).toBe(JSON.stringify({ type: "auth", state: "revoked" }));

      // Nothing of that sign-in's is left in the object, and the other browser is untouched.
      expect(await host.sockets(doomedBrowser.sid)).toBe(0);
      expect(survives.closed()).toBeUndefined();

      const before = survives.frames.length;

      await host.frame(other.cookie);
      await expect.poll(() => survives.frames.length, { timeout: 5_000 }).toBeGreaterThan(before);
    } finally {
      doomed.socket.close();
      survives.socket.close();
    }
  }
});

it("signs every sign-in out, closing each host's sockets", async () => {
  const feed = sessionsFeed();
  const firstFeed = await open(feed.path, mine.cookie);
  const otherFeed = await open(feed.path, other.cookie);

  try {
    const revoked = await SELF.fetch(devices, {
      method: "DELETE",
      headers: { Cookie: mine.cookie },
    });

    expect(revoked.status).toBe(200);

    await expect
      .poll(() => firstFeed.closed(), { timeout: 5_000 })
      .toEqual({
        code: SOCKET_SIGNED_OUT,
        reason: SOCKET_SIGNED_OUT_REASON,
      });
    await expect
      .poll(() => otherFeed.closed(), { timeout: 5_000 })
      .toEqual({
        code: SOCKET_SIGNED_OUT,
        reason: SOCKET_SIGNED_OUT_REASON,
      });

    expect(await feed.sockets(mine.sid)).toBe(0);
    expect(await feed.sockets(other.sid)).toBe(0);
  } finally {
    firstFeed.socket.close();
    otherFeed.socket.close();
  }
});

it("refuses a revoked sign-in's new upgrade with the sign-out 401, on every host", async () => {
  const { hosted, homed } = await sessions();

  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  expect((await SELF.fetch(`${devices}/${mine.sid}`, { method: "DELETE", headers })).status).toBe(
    200,
  );

  for (const path of [
    "/api/events",
    `/api/sessions/${hosted}/events`,
    `/api/sessions/${homed}/events`,
    "/api/projects/events",
  ]) {
    const refused = await SELF.fetch(`${worker}${path}`, {
      headers: { Cookie: mine.cookie, Upgrade: "websocket", Origin: worker },
    });

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(SIGNED_OUT_ELSEWHERE);
  }
});

it("ignores a client X-Dolly-Sid header and registers the request's own sign-in", async () => {
  const feed = sessionsFeed();

  const forged = "f".repeat(22);
  const socket = await open(feed.path, mine.cookie, { [SID_HEADER]: forged });

  try {
    const stored = await feed.tags(mine.sid);

    expect(stored).toHaveLength(1);
    expect(stored[0]?.tags).toContain(`sid:${mine.sid}`);
    expect(stored[0]?.tags).not.toContain(`sid:${forged}`);
    expect(await feed.sockets(forged)).toBe(0);
    expect(await registered(forged)).toBeUndefined();
  } finally {
    socket.socket.close();
  }
});

it("refuses the upgrade with 503 when the auth object cannot answer, and opens no socket", async () => {
  const feed = sessionsFeed();

  // An `auth` object from a build before sockets were registered: the call it never had throws.
  socketHostForTests(async () => {
    throw new TypeError("socketHost is not a function");
  });

  const refused = await SELF.fetch(`${worker}${feed.path}`, {
    headers: { Cookie: mine.cookie, Upgrade: "websocket", Origin: worker },
  });

  expect(refused.status).toBe(503);
  expect(refused.webSocket).toBeNull();
  expect(await feed.sockets(mine.sid)).toBe(0);
  expect(await registered(mine.sid)).toBeUndefined();
});

it("costs nothing while a socket is idle, and one check per sign-in while frames flow", async () => {
  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  const feed = projectsFeed();
  const socket = await open(feed.path, mine.cookie);

  const calls = countChecks();

  try {
    // An idle socket asks nothing: no timer, no poll, no frame.
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(0);

    // A hundred frames across a re-check boundary cost one call, not one per frame.
    await feed.expire(mine.sid);

    for (let index = 0; index < 100; index += 1) await feed.frame(mine.cookie);

    await frames(socket, 100);
    expect(socket.frames.length).toBeGreaterThanOrEqual(100);
    expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(1);
    expect(calls[0]?.host).toBe(`projects:${DIRECTORY}`);

    // Two sends racing on the same sign-in share the one call the second boundary needs.
    await feed.expire(mine.sid);
    await Promise.all([feed.frame(mine.cookie), feed.frame(mine.cookie)]);

    await frames(socket, 102);
    expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(2);
  } finally {
    socket.socket.close();
  }
});

/** Every host, with one session `owner` hosts and one in an object of its own. */
async function allHosts() {
  const { hosted, homed } = await sessions();

  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  return [
    sessionsFeed(),
    stream(hosted, "owner", mine.cookie),
    stream(homed, sessionObjectNameOf(homed), mine.cookie),
    projectsFeed(),
  ];
}

/** The version a feed frame carries, for the feeds whose protocol is a version the client follows. */
function versionOf(host: Host, frame: string) {
  const decoded = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.Finite }))(
    JSON.parse(frame),
  );

  return decoded.version;
}

it("stops a revoked sign-in's streaming when every close is lost, on every host", async () => {
  // The fast path is gone for every host: the agent objects and the directory are from the build
  // before `closeSocketsFor`, so each close `auth` makes throws and every retry keeps throwing.
  const closes = [
    Object.getOwnPropertyDescriptor(Agent.prototype, "closeSocketsFor"),
    Object.getOwnPropertyDescriptor(Projects.prototype, "closeSocketsFor"),
  ];

  Object.defineProperty(Agent.prototype, "closeSocketsFor", {
    value: undefined,
    configurable: true,
  });
  Object.defineProperty(Projects.prototype, "closeSocketsFor", {
    value: undefined,
    configurable: true,
  });

  try {
    for (const [index, host] of (await allHosts()).entries()) {
      const doomedBrowser = await signInBrowser(`lost-close-browser-${index}`);
      const doomed = await open(host.path, doomedBrowser.cookie);
      const survives = await open(host.path, other.cookie);

      try {
        const revoked = await SELF.fetch(`${devices}/${doomedBrowser.sid}`, {
          method: "DELETE",
          headers: { Cookie: other.cookie },
        });

        expect(revoked.status).toBe(200);
        // Nothing closed it: the host was never reached.
        expect(doomed.closed()).toBeUndefined();

        // A stream's first frame is its snapshot, whatever the sign-in is doing.
        if (host.tag === "stream") await frames(doomed);

        const before = doomed.frames.length;

        await host.expire(doomedBrowser.sid);
        await host.frame(other.cookie);

        await expect
          .poll(() => doomed.closed(), { timeout: 5_000 })
          .toEqual({
            code: SOCKET_SIGNED_OUT,
            reason: SOCKET_SIGNED_OUT_REASON,
          });

        // A feed's protocol carries the revocation frame; a stream has no frame to carry it, and
        // neither gets the frame that was due.
        expect(doomed.frames.slice(before)).toEqual(
          host.tag === "stream" ? [] : [JSON.stringify({ type: "auth", state: "revoked" })],
        );

        // The other browser got the frame: one sign-in's check delays nobody else's delivery.
        await frames(survives);
      } finally {
        doomed.socket.close();
        survives.socket.close();
      }
    }
  } finally {
    if (closes[0] !== undefined)
      Object.defineProperty(Agent.prototype, "closeSocketsFor", closes[0]);

    if (closes[1] !== undefined)
      Object.defineProperty(Projects.prototype, "closeSocketsFor", closes[1]);
  }
}, 60_000);

it("withholds frames and closes 1001 while auth is down, on every host, and the reconnect loses none", async () => {
  for (const host of await allHosts()) {
    const live = await open(host.path, mine.cookie);

    try {
      // A stream sends its snapshot on connect; a feed sends nothing until something changes, so one
      // frame establishes the version this socket has applied.
      if (host.tag !== "stream") await host.frame(mine.cookie);

      await frames(live);

      const before = live.frames.length;
      const lastVersion = host.tag === "stream" ? 0 : versionOf(host, live.frames.at(-1) ?? "{}");

      // `auth` refuses to answer at all: no frame may be delivered on an unverified sign-in.
      socketHostForTests(async () => {
        throw new Error("auth is unreachable");
      });

      await host.expire(mine.sid);
      await host.frame(mine.cookie);

      await expect
        .poll(() => live.closed(), { timeout: 5_000 })
        .toEqual({
          code: 1001,
          reason: "Sign-in check failed",
        });
      // The frame that was due never arrived.
      expect(live.frames).toHaveLength(before);

      // The browser reconnects: its upgrade is checked again, and what it gets is the whole state —
      // the stream's snapshot, or a feed version newer than anything it already applied.
      socketHostForTests();

      const again = await open(host.path, mine.cookie);

      try {
        if (host.tag === "stream") {
          await frames(again);

          const snapshot = again.frames[0] ?? "";

          expect(snapshot).toContain("another step");
          // One complete snapshot: the step appears once, so nothing is duplicated.
          expect(snapshot.split("another step")).toHaveLength(2);

          continue;
        }

        // A feed sends nothing on connect: the client refetches, and what it then applies is a
        // version past everything it had seen, never one it already applied.
        expect(again.frames).toEqual([]);

        await host.frame(mine.cookie);
        await host.frame(mine.cookie);

        await expect.poll(() => again.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);

        const versions = again.frames.map((frame) => versionOf(host, frame));

        expect(Math.min(...versions)).toBeGreaterThan(lastVersion);
        expect(new Set(versions).size).toBe(versions.length);
      } finally {
        again.socket.close();
      }
    } finally {
      live.socket.close();
    }
  }
}, 60_000);

it("closes an evicted host's still-open socket at its next frame after a revoke", async () => {
  const feed = sessionsFeed();
  const live = await open(feed.path, mine.cookie);

  expect(await feed.sockets(mine.sid)).toBe(1);

  // The registration holds the 64 most recent hosts: `agent:owner` is the oldest here, so the
  // flood evicts it. A revoke can no longer ask it to close.
  for (let index = 0; index < 64; index += 1)
    await env.AUTH.getByName("auth").socketHost(Date.now(), mine.sid, `agent:session-${index}`);

  expect(
    (await SELF.fetch(`${worker}/api/auth/devices/${mine.sid}`, { method: "DELETE", headers }))
      .status,
  ).toBe(200);

  // Nothing closed it directly; the frame path is what stops it, once the check is due again.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + 61_000));

  try {
    await feed.frame(mine.cookie);
  } finally {
    vi.useRealTimers();
  }

  await expect
    .poll(() => live.closed(), { timeout: 5_000 })
    .toEqual({ code: 4001, reason: "Signed out" });
  expect(live.frames.filter((frame) => frame.includes('"sessions"'))).toEqual([]);
}, 60_000);

it("refuses an upgrade from an older Worker that carries no sign-in", async () => {
  const response = await env.AGENT.getByName("owner").fetch(
    new Request("https://agent/sessions", { headers: { Upgrade: "websocket" } }),
  );

  // Sign-in is in force here: an untagged socket could never be found by a revoke, so the upgrade
  // is refused instead of being accepted as it was before this change.
  expect(response.status).toBe(503);

  const stored = await runInDurableObject(
    env.AGENT.getByName("owner"),
    (_, state) => state.getWebSockets("sessions").length,
  );

  expect(stored).toBe(0);
});

it("drops a client's seed marker, so it buys no unguarded socket", async () => {
  const feed = sessionsFeed();

  // A signed-in browser that also sends the marker: the Worker rebuilds this upgrade for the
  // object, so the header never reaches the host and the socket carries the sign-in.
  const live = await open(feed.path, mine.cookie, { "X-Dolly-Dev-Seed": "1" });

  const tags = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.getWebSockets(`sid:${mine.sid}`).map((socket) => state.getTags(socket)),
  );

  expect(tags).toHaveLength(1);
  expect(tags[0]).toContain("sessions");

  // And it is still closed by a revoke: the marker bought nothing.
  expect(
    (await SELF.fetch(`${worker}/api/auth/devices/${mine.sid}`, { method: "DELETE", headers }))
      .status,
  ).toBe(200);

  await expect
    .poll(() => live.closed(), { timeout: 5_000 })
    .toEqual({ code: 4001, reason: "Signed out" });

  // Without a sign-in at all the marker does not open a socket either: the gate answers first.
  const forged = await SELF.fetch(`${worker}${feed.path}`, {
    headers: { Upgrade: "websocket", Origin: worker, "X-Dolly-Dev-Seed": "1" },
  });

  expect(forged.status).toBe(401);
});

it("refuses an upgrade the auth object answers `refused`, even with a live cookie", async () => {
  const feed = sessionsFeed();

  socketHostForTests(async () => ({ state: "refused" }));

  const refused = await SELF.fetch(`${worker}${feed.path}`, {
    headers: { Cookie: mine.cookie, Upgrade: "websocket", Origin: worker },
  });

  expect(refused.status).toBe(401);
  expect(await refused.json()).toEqual(SIGNED_OUT_ELSEWHERE);
  expect(await feed.sockets(mine.sid)).toBe(0);
});

it("keeps a close that never lands owed until the sign-in's own window ends", async () => {
  const feed = sessionsFeed();
  const socket = await open(feed.path, mine.cookie);
  const closeSocketsFor = Object.getOwnPropertyDescriptor(Agent.prototype, "closeSocketsFor");

  // A host from the build before `closeSocketsFor`: every close `auth` makes throws, for ever.
  Object.defineProperty(Agent.prototype, "closeSocketsFor", {
    value: undefined,
    configurable: true,
  });

  try {
    expect((await SELF.fetch(`${devices}/${mine.sid}`, { method: "DELETE", headers })).status).toBe(
      200,
    );

    const owed = await registered(mine.sid);

    expect(owed).toMatchObject({ hosts: ["agent:owner"], pending: ["agent:owner"], attempts: 1 });
    // The first backoff is half a minute: a revoked socket is not left to the original attempt.
    expect((owed?.nextAt ?? 0) - Date.now()).toBeGreaterThanOrEqual(25_000);

    const auth = env.AUTH.getByName("auth");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(dueNow(owed?.nextAt));

    // Ten passes, each one due, and the registration is still owed: never dropped for counting.
    let attempts = 1;

    for (let pass = 0; pass < 10; pass += 1) {
      expect(await auth.retrySocketCloses(Date.now())).toEqual({ ok: true });

      const next = await registered(mine.sid);

      expect(next?.pending).toEqual(["agent:owner"]);
      expect(next?.attempts).toBe(attempts + 1);
      attempts = next?.attempts ?? attempts;

      vi.setSystemTime(dueNow(next?.nextAt));
    }

    expect(attempts).toBe(11);
    // The socket `auth` could not close is still the guard's problem, and the browser is still open.
    expect(socket.closed()).toBeUndefined();

    // Only the end of the sign-in's own window drops the registration.
    vi.setSystemTime(new Date((owed?.until ?? Date.now()) + 1));

    expect(await auth.retrySocketCloses(Date.now())).toEqual({ ok: true });
    vi.useRealTimers();

    expect(await registered(mine.sid)).toBeUndefined();
  } finally {
    vi.useRealTimers();

    if (closeSocketsFor !== undefined)
      Object.defineProperty(Agent.prototype, "closeSocketsFor", closeSocketsFor);

    socket.socket.close();
  }
}, 30_000);

it("costs exactly one Auth call per upgrade and none per message on an open stream", async () => {
  const { hosted } = await sessions();
  const host = stream(hosted, "owner", mine.cookie);
  const calls = countChecks();

  const socket = await open(host.path, mine.cookie);

  try {
    await frames(socket);

    // One call for the upgrade, before anything was forwarded.
    expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(1);
    expect(calls[0]?.host).toBe("agent:owner");

    // A second socket from the same sign-in to the same host is one more upgrade and one more call:
    // the registration is the same entry, so nothing is counted twice.
    const second = await open(host.path, mine.cookie);

    try {
      expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(2);
      expect((await registered(mine.sid))?.hosts).toEqual(["agent:owner"]);
    } finally {
      second.socket.close();
    }

    // A message moves the transcript and sends frames, and asks nothing: the check is fresh.
    for (let sent = 0; sent < 3; sent += 1) await host.frame(mine.cookie);

    await frames(socket, 4);
    expect(calls.filter((call) => call.sid === mine.sid)).toHaveLength(2);

    // Nothing that went over the socket is a credential.
    const access = mine.cookie.split(";")[0]?.split("=")[1] ?? "no-access-cookie";

    expect(access).not.toBe("no-access-cookie");
    expect(socket.frames.join("\n")).not.toContain(access);
  } finally {
    socket.socket.close();
  }
});

it("closes a socket whose host failed once, on auth's own retry", async () => {
  const feed = sessionsFeed();
  const socket = await open(feed.path, mine.cookie);
  const real = Agent.prototype.closeSocketsFor;
  let attempts = 0;

  // The first close is lost; the second is the alarm's retry, and it is answered.
  Object.defineProperty(Agent.prototype, "closeSocketsFor", {
    configurable: true,
    value: async function (this: Agent, sid: string) {
      attempts += 1;

      if (attempts === 1) throw new Error("the socket host did not answer");

      return real.call(this, sid);
    },
  });

  try {
    expect((await SELF.fetch(`${devices}/${mine.sid}`, { method: "DELETE", headers })).status).toBe(
      200,
    );
    expect(socket.closed()).toBeUndefined();

    const owed = await registered(mine.sid);

    expect(owed).toMatchObject({ pending: ["agent:owner"], attempts: 1 });

    // Nothing is due before the backoff; the pass the alarm schedules is the one that asks again.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(dueNow(owed?.nextAt));

    expect(await runDurableObjectAlarm(env.AUTH.getByName("auth"))).toBe(true);
    vi.useRealTimers();

    await expect
      .poll(() => socket.closed(), { timeout: 5_000 })
      .toEqual({
        code: SOCKET_SIGNED_OUT,
        reason: SOCKET_SIGNED_OUT_REASON,
      });
    expect(await registered(mine.sid)).toBeUndefined();
  } finally {
    Object.defineProperty(Agent.prototype, "closeSocketsFor", {
      configurable: true,
      value: real,
    });
    socket.socket.close();
  }
});

it("refuses a socket for a sign-in whose renewal record is gone, though its cookie is still live", async () => {
  const stale = await signInBrowser("expired-browser");

  // Expired and pruned: the sign-in has no record left, and it was never revoked. The access cookie
  // it still holds is valid for its remaining minutes, so only the `auth` question can refuse it.
  const hash = await tokenHash("expired-browser");

  await runInDurableObject(env.AUTH.getByName("auth"), (_, state) =>
    state.storage.delete(`auth:renewal:${hash}`),
  );

  const feed = sessionsFeed();

  const refused = await SELF.fetch(`${worker}${feed.path}`, {
    headers: { Cookie: stale.cookie, Upgrade: "websocket", Origin: worker },
  });

  expect(refused.status).toBe(401);
  expect(await refused.json()).toEqual(SIGNED_OUT_ELSEWHERE);
  expect(await feed.sockets(stale.sid)).toBe(0);
});

it("keeps the test seam inert without the test binding", async () => {
  const feed = sessionsFeed();
  const live = await open(feed.path, mine.cookie);

  try {
    // The same replaced call a skew test installs, which would refuse every sign-in.
    socketHostForTests(async () => ({ state: "refused" }));

    const previous = await runInDurableObject(env.AGENT.getByName("owner"), (agent) => {
      const held = agent["env"].DOLLY_TEST;

      agent["env"].DOLLY_TEST = "0";

      return held;
    });

    try {
      await feed.expire(mine.sid);
      await feed.frame(mine.cookie);

      // The guard asked the real `auth` object, not the replaced call: the frame arrived and the
      // socket is still open.
      await frames(live);
      expect(live.closed()).toBeUndefined();

      // The upgrade path reads the same gate, from the Worker's own binding.
      const previousWorker = env.DOLLY_TEST;

      env.DOLLY_TEST = "0";

      try {
        const upgraded = await SELF.fetch(`${worker}${feed.path}`, {
          headers: { Cookie: mine.cookie, Upgrade: "websocket", Origin: worker },
        });

        expect(upgraded.status).toBe(101);
        upgraded.webSocket?.accept();
        upgraded.webSocket?.close();
      } finally {
        env.DOLLY_TEST = previousWorker;
      }
    } finally {
      await runInDurableObject(env.AGENT.getByName("owner"), (agent) => {
        agent["env"].DOLLY_TEST = previous;
      });
    }
  } finally {
    socketHostForTests();
    live.socket.close();
  }
});

it("refuses an untagged host upgrade with the seed marker where sign-in is in force", async () => {
  const host = env.AGENT.getByName("owner");

  await runInDurableObject(host, (agent) => {
    Object.defineProperty(agent, "env", {
      value: { ...agent["env"], DEV_SIGNED_IN: "false", DOLLY_TEST: "0" },
      configurable: true,
    });
  });

  const response = await host.fetch(
    new Request("https://agent/sessions", {
      headers: { Upgrade: "websocket", "X-Dolly-Dev-Seed": "1" },
    }),
  );

  expect(response.status).toBe(503);
  expect(await runInDurableObject(host, (_, state) => state.getWebSockets("sessions").length)).toBe(
    0,
  );
});

function authAlarmAt() {
  return runInDurableObject(env.AUTH.getByName("auth"), (_, state) => state.storage.getAlarm());
}

it.each([false, true])(
  "retries staggered closes after eviction (first retry fails: %s)",
  async (failFirstRetry) => {
    const auth = env.AUTH.getByName("auth");
    const start = Date.now();
    const calls: string[] = [];
    const firstAt = start + 30_000;
    const secondAt = start + 35_000;

    socketCloseForTests(async (_, sid) => {
      calls.push(sid);

      if (Date.now() < firstAt || (failFirstRetry && sid === mine.sid && Date.now() === firstAt))
        throw new Error("host unavailable");
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({ state: "ok" });
    expect(await auth.revokeSid(Date.now(), mine.sid)).toEqual({ state: "ok" });
    expect((await registered(mine.sid))?.nextAt).toBe(firstAt);
    expect(await authAlarmAt()).toBe(firstAt);

    vi.setSystemTime(start + 5_000);
    expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({ state: "ok" });
    expect(await auth.revokeSid(Date.now(), other.sid)).toEqual({ state: "ok" });
    expect((await registered(other.sid))?.nextAt).toBe(secondAt);
    expect(await authAlarmAt()).toBe(firstAt);

    // The stored alarm and registrations survive eviction; no unrelated request re-arms the timer.
    await evictDurableObject(auth);
    vi.setSystemTime(firstAt);
    expect(await runDurableObjectAlarm(env.AUTH.getByName("auth"))).toBe(true);
    expect(calls).toEqual([mine.sid, other.sid, mine.sid]);
    expect(await authAlarmAt()).toBe(secondAt);

    vi.setSystemTime(secondAt);
    expect(await runDurableObjectAlarm(env.AUTH.getByName("auth"))).toBe(true);
    expect(calls).toEqual([mine.sid, other.sid, mine.sid, other.sid]);
    expect(await registered(other.sid)).toBeUndefined();

    if (failFirstRetry) {
      expect(await authAlarmAt()).toBe(firstAt + 60_000);
      vi.setSystemTime(firstAt + 60_000);
      expect(await runDurableObjectAlarm(env.AUTH.getByName("auth"))).toBe(true);
      expect(calls.at(-1)).toBe(mine.sid);
    }

    expect(await registered(mine.sid)).toBeUndefined();
    expect(await authAlarmAt()).toBeNull();
  },
);

it.each([
  { count: 16, hostsPerSid: 1, cap: 15 },
  { count: 1, hostsPerSid: 31, cap: 30 },
])("re-arms for closes left by the $cap-per-pass cap", async ({ count, hostsPerSid, cap }) => {
  const auth = env.AUTH.getByName("auth");
  const due = Date.now() + 30_000;
  const sids = Array.from({ length: count }, (_, index) => String(index).padStart(22, "s"));
  const hosts = Array.from({ length: hostsPerSid }, (_, index) => `agent:host-${index}`);
  const calls: string[] = [];

  // In the split-host case, a failed call must back off without making the last host wait.
  const failsFirst = hostsPerSid > cap;
  const firstCall = `${sids[0]}/${hosts[0]}`;

  socketCloseForTests(async (host, sid) => {
    const call = `${sid}/${host}`;

    calls.push(call);

    if (failsFirst && call === firstCall && Date.now() === due)
      throw new Error("first host unavailable");
  });
  await runInDurableObject(auth, async (_, state) => {
    for (const sid of sids)
      await state.storage.put(`auth:sockets:${sid}`, {
        hosts,
        pending: hosts,
        nextAt: due,
        attempts: 1,
        until: due + 900_000,
      } satisfies Registration);

    await state.storage.setAlarm(due);
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(due);
  expect(await runDurableObjectAlarm(auth)).toBe(true);
  expect(calls).toHaveLength(cap);
  expect(await authAlarmAt()).toBe(due);
  expect(await runDurableObjectAlarm(auth)).toBe(true);
  expect(new Set(calls)).toEqual(
    new Set(sids.flatMap((sid) => hosts.map((host) => `${sid}/${host}`))),
  );
  expect(calls).toHaveLength(count * hostsPerSid);

  if (failsFirst) {
    expect((await registered(sids[0]!))?.pending).toEqual([hosts[0]]);
    expect(await authAlarmAt()).toBe(due + 60_000);
    vi.setSystemTime(due + 60_000);
    expect(await runDurableObjectAlarm(auth)).toBe(true);
    expect(calls.at(-1)).toBe(firstCall);
  }

  expect((await Promise.all(sids.map(registered))).every((entry) => entry === undefined)).toBe(
    true,
  );
  expect(await authAlarmAt()).toBeNull();
});

it.each(["one", "all", "self"] as const)(
  "closes the socket by alarm when %s revocation is interrupted before the first call",
  async (scope) => {
    const auth = env.AUTH.getByName("auth");
    const live = await open(sessionsFeed().path, mine.cookie);

    const interrupt = vi.fn(() => {
      throw new Error("revocation interrupted");
    });

    const owner = vi.spyOn(Agent.prototype, "authSignOut");

    beforeSocketCloseForTests(interrupt);

    try {
      await runInDurableObject(auth, async (instance) => {
        const revoke = {
          one: () => instance.revokeSid(Date.now(), mine.sid),
          all: () => instance.revokeAll(Date.now()),
          self: () => instance.signOut(Date.now(), "test-session-token"),
        }[scope];

        await expect(revoke()).rejects.toThrow("revocation interrupted");
      });
      expect(interrupt).toHaveBeenCalledOnce();
      expect(owner).not.toHaveBeenCalled();
      expect(live.closed()).toBeUndefined();
      expect(await auth.renew(Date.now(), "test-session-token")).toEqual({ state: "none" });
      expect(await registered(mine.sid)).toMatchObject({ pending: ["agent:owner"] });

      const due = await authAlarmAt();

      expect(due).toBeTypeOf("number");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(dueNow(due ?? undefined));
      expect(await runDurableObjectAlarm(auth)).toBe(true);
      await expect.poll(() => live.closed()).toMatchObject({ code: 4001 });
      expect(await registered(mine.sid)).toBeUndefined();
    } finally {
      live.socket.close();
    }
  },
);

it("ignores the post-commit interruption seam without the test binding", async () => {
  const auth = env.AUTH.getByName("auth");
  const live = await open(sessionsFeed().path, mine.cookie);

  const interrupt = vi.fn(() => {
    throw new Error("revocation interrupted");
  });

  beforeSocketCloseForTests(interrupt);
  await runInDurableObject(auth, (instance) => {
    Object.defineProperty(instance, "env", {
      value: { ...instance["env"], DOLLY_TEST: "0" },
      configurable: true,
    });
  });

  try {
    expect(await auth.revokeSid(Date.now(), mine.sid)).toEqual({ state: "ok" });
    expect(interrupt).not.toHaveBeenCalled();
    await expect.poll(() => live.closed()).toMatchObject({ code: 4001 });
  } finally {
    live.socket.close();
  }
});

it("times out a hung host and reaches all twenty healthy sign-ins in two alarm passes", async () => {
  const auth = env.AUTH.getByName("auth");
  const due = Date.now() + 30_000;
  const sids = Array.from({ length: 21 }, (_, index) => String(index).padStart(22, "0"));
  const hung = sids[0]!;
  const calls: string[] = [];
  let release: (() => void) | undefined;

  socketCloseForTests(async (_, sid) => {
    calls.push(sid);

    if (sid === hung) {
      vi.setSystemTime(due + SOCKET_CLOSE_TIMEOUT_MS);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
  });
  await runInDurableObject(auth, async (_, state) => {
    for (const sid of sids)
      await state.storage.put(`auth:sockets:${sid}`, {
        hosts: ["agent:owner"],
        pending: ["agent:owner"],
        nextAt: due,
        attempts: 1,
        until: due + 900_000,
      } satisfies Registration);

    await state.storage.setAlarm(due);
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(due);

  try {
    expect(await runDurableObjectAlarm(auth)).toBe(true);
    expect(calls).toEqual(sids.slice(0, 15));
    expect(await authAlarmAt()).toBe(due + SOCKET_CLOSE_TIMEOUT_MS);
    expect(await runDurableObjectAlarm(auth)).toBe(true);
    expect(calls).toEqual(sids);
    expect(await registered(hung)).toMatchObject({
      pending: ["agent:owner"],
      nextAt: due + SOCKET_CLOSE_TIMEOUT_MS + 60_000,
    });
    expect((await Promise.all(sids.slice(1).map(registered))).every((entry) => !entry)).toBe(true);
    expect(await authAlarmAt()).toBe(due + SOCKET_CLOSE_TIMEOUT_MS + 60_000);
  } finally {
    release?.();
  }
});

it("timestamps a successful delayed re-check at its start, not receipt", async () => {
  const feed = sessionsFeed();
  const live = await open(feed.path, mine.cookie);
  const start = Date.now();
  let calls = 0;

  socketHostForTests(async () => {
    calls += 1;

    if (calls === 1) {
      vi.setSystemTime(start + 500);

      return { state: "ok" };
    }

    return { state: "refused" };
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);

  try {
    await feed.expire(mine.sid);
    await feed.frame(mine.cookie);
    await frames(live);
    expect((await feed.tags(mine.sid))[0]?.attachment.checkedAt).toBe(start);

    vi.setSystemTime(start + SID_RECHECK_MS);
    await feed.frame(mine.cookie);
    await expect.poll(() => live.closed()).toMatchObject({ code: 4001 });
    expect(calls).toBe(2);
  } finally {
    live.socket.close();
  }
});
