import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SID,
  DEV_SEED_HEADER,
  SID_HEADER,
  SOCKET_SIGNED_OUT,
  SOCKET_SIGNED_OUT_REASON,
  type AuthFeedFrame,
  type SocketHostPurpose,
} from "./auth-contract";
import { devSignedIn } from "./dev-seed";
import type { Env } from "./env";

/**
 * The sign-in half of a WebSocket, on the object that hosts it.
 *
 * A socket is authenticated once, at its upgrade (`auth.socketHost`, called by the Worker), and the
 * Worker names the sign-in to the host with `SID_HEADER`. The host then carries that sign-in three
 * ways: a `sid:<sid>` hibernation tag, so a sign-out elsewhere can find the socket with a tag
 * lookup and no in-memory list; the `sid` and `checkedAt` in the socket's attachment, which the
 * platform keeps across hibernation; and this guard, which re-asks `auth` about a sign-in that has
 * not been confirmed for `SID_RECHECK_MS` before a frame goes to its sockets.
 *
 * The guard is the fail-closed half: `closeSocketsFor` (called by `auth` on sign-out) is the fast
 * path, and a close that never arrives must not leave a revoked browser streaming. A frame is only
 * ever delivered after a check that is at most `SID_RECHECK_MS` old, and a check that throws, times
 * out or answers a shape this build does not know closes the socket instead of delivering. There is
 * no timer and no stored state: an idle socket costs nothing because nothing is sent to it, and a
 * socket that streams costs one `Auth` call per sign-in per minute, whatever its frame rate.
 */

/** The hibernation tag that names one sign-in's sockets, beside their feed's own tag. */
const SID_TAG = "sid:";

/**
 * How long a check is trusted: the longest a revoked sign-in's socket can keep receiving frames
 * after a sign-out whose close was lost, and the longest an `Auth` outage withholds live updates.
 */
export const SID_RECHECK_MS = 60_000;

/** How long one check may take. Past this the sign-in is unverified, which is never a delivery. */
export const SID_CHECK_TIMEOUT_MS = 2_000;

/**
 * Whether this deployment signs browsers in at all. Seeded dev mode has no sign-in — the same
 * predicate the seed itself uses (`devSignedIn`) — so its sockets are untagged on purpose and
 * nothing can close them.
 */
export function signInInForce(env: Env): boolean {
  return !devSignedIn(env);
}

/**
 * Whether the seed marker is believed here. A deployment signs its browsers in unless it is the
 * seed, so only the seed (or a test run of one) may take the marker at its word; a host that
 * signs browsers in refuses an untagged upgrade even when the header arrives.
 */
export function seededMarkerTrusted(env: Env): boolean {
  return devSignedIn(env) || env.DOLLY_TEST === "1";
}

/**
 * The refusal an upgrade without a sign-in gets where sign-in is in force: an older Worker during a
 * deploy, or an internal caller. Never an untagged socket that a revoke cannot find. Dev-seed mode
 * answers nothing and the upgrade is accepted exactly as before.
 */
export function untaggedRefusal(
  env: Env,
  sid: string | undefined,
  seeded = false,
): Response | undefined {
  if ((seeded && seededMarkerTrusted(env)) || !signInInForce(env) || sid !== undefined)
    return undefined;

  return new Response("Sign-in required", { status: 503 });
}

/** What a revoked socket's feed publishes before it closes, where its protocol carries frames. */
export const REVOKED_FRAME: AuthFeedFrame = { type: "auth", state: "revoked" };

/** The close an unverifiable sign-in's sockets get: a reconnect is checked again at its upgrade. */
const UNVERIFIED_CODE = 1001;
const UNVERIFIED_REASON = "Sign-in check failed";

/**
 * What a hosted socket's attachment holds, as far as this build reads it: the sign-in fields below
 * beside whatever the feed stores of its own (`session` for a session's event stream). The sign-in
 * fields arrived after the first sockets, so a socket from an older build decodes without them.
 */
const Attachment = Schema.Struct({
  session: Schema.optional(Schema.String),
  sid: Schema.optional(Schema.String),
  checkedAt: Schema.optional(Schema.Finite),
  /** The seeded dev sign-in accepted this socket: it has no sid, and none is expected. */
  devSeed: Schema.optional(Schema.Boolean),
});

/** The attachment fields this module owns: which sign-in, and when it was last confirmed. */
export type SocketAttachment = {
  readonly session?: string;
  readonly sid?: string;
  readonly devSeed?: boolean;
  /** A moment from the host's clock, never from a client: when this sign-in was last confirmed. */
  readonly checkedAt?: number;
};

/** `agent:<object name>` / `projects:<object name>`: how `auth` names an object that hosts sockets. */
export function socketHostName(
  kind: "agent" | "projects",
  name: string | undefined,
): string | undefined {
  return name === undefined || name === "" ? undefined : `${kind}:${name}`;
}

/** The tag that makes one sign-in's sockets findable without an in-memory list. */
export const sidTag = (sid: string) => `${SID_TAG}${sid}`;

/** The tags one accepted socket carries: its feed's own, plus its sign-in's when it has one. */
export function socketTags(tag: string, sid: string | undefined) {
  return sid === undefined ? [tag] : [tag, sidTag(sid)];
}

/** The sign-in a set of hibernation tags names, if any (a socket from an older build has none). */
export function signInOfTags(tags: readonly string[]): string | undefined {
  for (const tag of tags)
    if (tag.startsWith(SID_TAG)) {
      const sid = tag.slice(SID_TAG.length);

      return SID.test(sid) ? sid : undefined;
    }

  return undefined;
}

/** The sign-in an internal upgrade names, or undefined for a request from an older Worker. */
export function signInOfRequest(request: Request): string | undefined {
  const sid = request.headers.get(SID_HEADER) ?? undefined;

  return sid !== undefined && SID.test(sid) ? sid : undefined;
}

/** The attachment of a socket accepted by this build: which sign-in, and when it was confirmed. */
export function signInFields(
  fields: SocketAttachment,
  sid: string | undefined,
  now: number,
  devSeed = false,
): SocketAttachment {
  if (sid !== undefined) return { ...fields, sid, checkedAt: now };

  return devSeed ? { ...fields, devSeed: true } : fields;
}

/** Whether an upgrade the Worker forwarded is the seeded dev sign-in: no cookie, no sid. */
export function seededUpgrade(request: Request): boolean {
  return request.headers.get(DEV_SEED_HEADER) === "1";
}

/** What a socket's attachment decodes to: absent for a socket that carries none. */
function attachment(socket: WebSocket): SocketAttachment | undefined {
  const decoded = Schema.decodeUnknownOption(Attachment)(socket.deserializeAttachment());

  return Option.isSome(decoded) ? decoded.value : undefined;
}

/** When this socket's sign-in was last confirmed: 0 for a socket that carries no sign-in. */
function freshCheck(checkedAt: number, now: number) {
  return now >= checkedAt && now - checkedAt < SID_RECHECK_MS;
}

function checkedAtOf(socket: WebSocket): number {
  return attachment(socket)?.checkedAt ?? 0;
}

/** Record that this socket's sign-in was confirmed at `now`, keeping the rest of its attachment. */
function markChecked(socket: WebSocket, now: number): void {
  const raw = attachment(socket);

  if (raw === undefined) return;

  try {
    socket.serializeAttachment({ ...raw, checkedAt: now });
  } catch {
    // A socket closing under us: its tags still find it for a close.
  }
}

/**
 * Close every socket in one list: the feed's last frame first where its protocol has one, then the
 * code. Idempotent — a socket already closing simply is not counted — and the answer is how many
 * were closed, which is what a host reports for `closeSocketsFor`.
 */
export function closeSignInSockets(
  sockets: readonly WebSocket[],
  code: number,
  reason: string,
  frame?: AuthFeedFrame,
): number {
  let closed = 0;

  for (const socket of sockets) {
    if (frame !== undefined)
      try {
        socket.send(JSON.stringify(frame));
      } catch {
        // Closing as we write to it.
      }

    try {
      socket.close(code, reason);
      closed += 1;
    } catch {
      // Already closed: nothing to count.
    }
  }

  return closed;
}

/** The answer to one `auth` question about a sign-in: `ok`, `refused`, or this build cannot tell. */
type Verdict = "ok" | "refused" | "unknown";

/** The verdict every failure answers: never a delivery, never a refusal of a sign-in that is fine. */
const UNKNOWN: Verdict = "unknown";

/** What one `auth` call answers, as far as this build reads it: a `state`, whatever else it carries. */
export type SocketHostAnswer = { readonly state?: string | undefined };

/**
 * One `Auth` call, as the seam tests replace: the upgrade's registration and the guard's re-check
 * both go through it, so a fake object at this boundary is the object's own shape and nothing else.
 * Production always asks the real `auth` object; there is no other path.
 */
export type SocketHostCall = (
  env: Env,
  host: string,
  sid: string,
  purpose: SocketHostPurpose,
) => Promise<SocketHostAnswer>;

/** The real call: the `auth` object's own answer about one sign-in and one host. */
const askSocketHost: SocketHostCall = (env, host, sid, purpose) =>
  env.AUTH.getByName("auth").socketHost(Date.now(), sid, host, purpose);

/** A replaced call, while a test run has installed one (see `socketHostForTests`). */
let socketHostOverride: SocketHostCall | undefined;

/**
 * Tests only: replace the `Auth` call with one of another shape (an object from an older build, or
 * one that cannot answer), or restore the real one with no argument. It is only honoured while the
 * test binding is set (`DOLLY_TEST`), so a production build that exported this name still asks
 * `auth`: nothing outside a test run can make a socket's sign-in go unasked.
 */
export const socketHostForTests = (next?: SocketHostCall) => {
  socketHostOverride = next;
};

/** The call to use here: the test override only where the test binding says so. */
function socketHostCaller(env: Env): SocketHostCall {
  const override = env.DOLLY_TEST === "1" ? socketHostOverride : undefined;

  return override ?? askSocketHost;
}

const Answer = Schema.Struct({ state: Schema.String });

/** One answer's `state`, as this build reads it: anything else is "cannot tell", never a yes. */
function verdictOfState(state: string): Verdict {
  return Match.value(state).pipe(
    Match.when("ok", () => "ok" as const),
    Match.when("refused", () => "refused" as const),
    Match.orElse(() => "unknown" as const),
  );
}

function verdictOf(answer: SocketHostAnswer | undefined): Verdict {
  const decoded = Schema.decodeUnknownOption(Answer)(answer);

  return Option.isSome(decoded) ? verdictOfState(decoded.value.state) : "unknown";
}

/**
 * The answer to one question about one sign-in, never longer than `SID_CHECK_TIMEOUT_MS` and never
 * a throw: a host this object cannot name, a call that fails and a shape this build does not know
 * are all `unknown`, which every caller treats as "do not deliver".
 */
async function ask(
  env: Env,
  host: string | undefined,
  sid: string,
  purpose: SocketHostPurpose,
): Promise<Verdict> {
  if (host === undefined) return "unknown";

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const call = socketHostCaller(env)(env, host, sid, purpose).then(verdictOf, () => UNKNOWN);

    const timeout = new Promise<Verdict>((resolve) => {
      timer = setTimeout(() => resolve("unknown"), SID_CHECK_TIMEOUT_MS);
    });

    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** What an upgrade may answer: `ok` forwards, `refused` is the sign-out 401, the rest is a 503. */
export type UpgradeAnswer = "ok" | "refused" | "unavailable";

/**
 * The one `Auth` call a WebSocket upgrade makes: may this sign-in hold a socket on this host? A
 * socket that could not be registered (or that answers a shape this build does not know) must not
 * exist, so the Worker refuses the upgrade instead of forwarding it.
 */
export async function checkSocketHost(env: Env, sid: string, host: string): Promise<UpgradeAnswer> {
  return Match.value(await ask(env, host, sid, "upgrade")).pipe(
    Match.when("ok", () => "ok" as const),
    Match.when("refused", () => "refused" as const),
    Match.orElse(() => "unavailable" as const),
  );
}

type Group = { readonly sid: string | undefined; readonly sockets: readonly WebSocket[] };

/**
 * The send-side guard of one socket-hosting object. A host owns one, and every path that writes a
 * frame to a socket goes through `send`, so a frame cannot reach a socket whose sign-in this host
 * has not confirmed inside `SID_RECHECK_MS`.
 */
export class SignInGuard {
  /** The checks in flight, one per sign-in: a concurrent frame waits on the same answer. */
  private readonly inflight = new Map<string, Promise<{ verdict: Verdict; startedAt: number }>>();

  /** One delivery chain per sign-in, so frames to one sign-in keep their order and no other waits. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly kind: "agent" | "projects",
  ) {}

  /** The name this object registers under, as `auth` closes it by (`agent:owner`, `projects:projects`). */
  host(): string | undefined {
    return socketHostName(this.kind, this.ctx.id.name);
  }

  /**
   * Deliver one frame to `sockets`, grouped by sign-in: a sign-in whose check is due waits for its
   * own check alone, so a slow or failing `Auth` never delays another browser's frame, and the wait
   * is bounded by `SID_CHECK_TIMEOUT_MS`. Nothing is queued for a socket whose sign-in was refused
   * or could not be verified: those sockets are closed here instead.
   */
  send(sockets: readonly WebSocket[], body: string, options: { frame?: boolean } = {}): void {
    for (const group of this.groups(sockets)) this.deliver(group, body, options.frame === true);
  }

  /** One group per sign-in: a socket with no sign-in (an older build's) keeps today's behaviour. */
  private groups(sockets: readonly WebSocket[]): Group[] {
    const open = new Map<string | undefined, WebSocket[]>();

    for (const socket of sockets) {
      const sid = signInOfTags(this.ctx.getTags(socket));
      const group = open.get(sid);

      if (group === undefined) open.set(sid, [socket]);
      else group.push(socket);
    }

    return [...open].map(([sid, group]) => ({ sid, sockets: group }));
  }

  private deliver(group: Group, body: string, frame: boolean): void {
    const key = group.sid ?? "";
    const prior = this.chains.get(key) ?? Promise.resolve();

    const next = prior.then(async () => {
      const deliverable = await this.deliverable(group, frame);

      for (const socket of deliverable)
        try {
          socket.send(body);
        } catch {
          // A socket closing as we send; its close handler cleans up.
        }
    });

    const settled = next.then(
      () => undefined,
      () => undefined,
    );

    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
  }

  /**
   * The sockets of one group that may receive this frame: a due check runs here, once per sign-in.
   * A socket that may not is closed, and only the sockets that answered yes are returned.
   */
  private async deliverable(group: Group, frame: boolean): Promise<readonly WebSocket[]> {
    // A socket with no sign-in is one an older build accepted during a deploy, or a dev-seed one.
    // Where sign-in is in force no revoke can find it and no check can clear it, so it is closed
    // here: the frame is not delivered and the reconnect is tagged. Dev-seed mode has no sign-in to
    // enforce and keeps its behaviour.
    if (group.sid === undefined) return this.untaggedDeliverable(group);

    const now = Date.now();

    if (group.sockets.every((socket) => freshCheck(checkedAtOf(socket), now))) return group.sockets;

    const { verdict, startedAt } = await this.check(group.sid);

    if (verdict === "ok" && freshCheck(startedAt, Date.now())) {
      for (const socket of group.sockets) markChecked(socket, startedAt);

      return group.sockets;
    }

    if (verdict === "refused") {
      closeSignInSockets(
        group.sockets,
        SOCKET_SIGNED_OUT,
        SOCKET_SIGNED_OUT_REASON,
        frame ? REVOKED_FRAME : undefined,
      );

      return [];
    }

    // Unverified, never delivered: the browser's reconnect is checked at its upgrade.
    closeSignInSockets(group.sockets, UNVERIFIED_CODE, UNVERIFIED_REASON);

    return [];
  }

  /**
   * The untagged sockets of one group that may receive this frame. The seed mark exempts only the
   * socket that carries it: an older build's untagged socket beside a seeded one is still closed.
   */
  private untaggedDeliverable(group: Group): readonly WebSocket[] {
    if (!signInInForce(this.env)) return group.sockets;

    const trusted = seededMarkerTrusted(this.env);
    const deliver: WebSocket[] = [];
    const refuse: WebSocket[] = [];

    for (const socket of group.sockets) {
      if (trusted && attachment(socket)?.devSeed === true) deliver.push(socket);
      else refuse.push(socket);
    }

    if (refuse.length > 0) closeSignInSockets(refuse, UNVERIFIED_CODE, UNVERIFIED_REASON);

    return deliver;
  }

  /** One in-flight check per sign-in: concurrent frames for one sign-in share one `Auth` call. */
  private check(sid: string) {
    const running = this.inflight.get(sid);

    if (running !== undefined) return running;

    const startedAt = Date.now();

    const call = ask(this.env, this.host(), sid, "recheck").then((verdict) => ({
      verdict,
      startedAt,
    }));

    this.inflight.set(sid, call);
    void call.then(() => {
      if (this.inflight.get(sid) === call) this.inflight.delete(sid);
    });

    return call;
  }
}
