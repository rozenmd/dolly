import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SID,
  DEV_SEED_HEADER,
  SID_HEADER,
  SIGN_IN_FRESH_MS,
  SOCKET_SIGNED_OUT,
  SOCKET_SIGNED_OUT_REASON,
  type AuthFeedFrame,
  type SocketHostPurpose,
} from "./auth-contract";
import { devSignedIn } from "./dev-seed";
import type { Env } from "./env";

const SID_TAG = "sid:";

export const SID_RECHECK_MS = SIGN_IN_FRESH_MS;

export const SID_CHECK_TIMEOUT_MS = 2_000;

export function signInInForce(env: Env): boolean {
  return !devSignedIn(env);
}

export function seededMarkerTrusted(env: Env): boolean {
  return devSignedIn(env) || env.DOLLY_TEST === "1";
}

export function untaggedRefusal(
  env: Env,
  sid: string | undefined,
  seeded = false,
): Response | undefined {
  if ((seeded && seededMarkerTrusted(env)) || !signInInForce(env) || sid !== undefined)
    return undefined;

  return new Response("Sign-in required", { status: 503 });
}

export const REVOKED_FRAME: AuthFeedFrame = { type: "auth", state: "revoked" };

const UNVERIFIED_CODE = 1001;
const UNVERIFIED_REASON = "Sign-in check failed";

const Attachment = Schema.Struct({
  session: Schema.optional(Schema.String),
  sid: Schema.optional(Schema.String),
  checkedAt: Schema.optional(Schema.Finite),
  devSeed: Schema.optional(Schema.Boolean),
});

export type SocketAttachment = {
  readonly session?: string;
  readonly sid?: string;
  readonly devSeed?: boolean;
  readonly checkedAt?: number;
};

export function socketHostName(
  kind: "agent" | "projects",
  name: string | undefined,
): string | undefined {
  return name === undefined || name === "" ? undefined : `${kind}:${name}`;
}

export const sidTag = (sid: string) => `${SID_TAG}${sid}`;

export function socketTags(tag: string, sid: string | undefined) {
  return sid === undefined ? [tag] : [tag, sidTag(sid)];
}

export function signInOfTags(tags: readonly string[]): string | undefined {
  for (const tag of tags)
    if (tag.startsWith(SID_TAG)) {
      const sid = tag.slice(SID_TAG.length);

      return SID.test(sid) ? sid : undefined;
    }

  return undefined;
}

export function signInOfRequest(request: Request): string | undefined {
  const sid = request.headers.get(SID_HEADER) ?? undefined;

  return sid !== undefined && SID.test(sid) ? sid : undefined;
}

export function signInFields(
  fields: SocketAttachment,
  sid: string | undefined,
  devSeed = false,
): SocketAttachment {
  if (sid !== undefined) return { ...fields, sid };

  return devSeed ? { ...fields, devSeed: true } : fields;
}

export function seededUpgrade(request: Request): boolean {
  return request.headers.get(DEV_SEED_HEADER) === "1";
}

function attachment(socket: WebSocket): SocketAttachment | undefined {
  const decoded = Schema.decodeUnknownOption(Attachment)(socket.deserializeAttachment());

  return Option.isSome(decoded) ? decoded.value : undefined;
}

function freshCheck(checkedAt: number, now: number) {
  return now >= checkedAt && now - checkedAt < SID_RECHECK_MS;
}

function checkedAtOf(socket: WebSocket): number {
  return attachment(socket)?.checkedAt ?? 0;
}

function markChecked(socket: WebSocket, now: number): void {
  const raw = attachment(socket);

  if (raw === undefined) return;

  try {
    socket.serializeAttachment({ ...raw, checkedAt: now });
  } catch {}
}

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
      } catch {}

    try {
      socket.close(code, reason);
      closed += 1;
    } catch {}
  }

  return closed;
}

export function closeEvictedSockets(sockets: readonly WebSocket[]) {
  const live = sockets.filter((socket) => socket.readyState === WebSocket.OPEN);
  const closed = closeSignInSockets(live, UNVERIFIED_CODE, UNVERIFIED_REASON);

  return closed === live.length;
}

type Verdict = "ok" | "refused" | "unknown";

const UNKNOWN: Verdict = "unknown";

export type SocketHostAnswer = { readonly state?: string | undefined };

export type SocketHostCall = (
  env: Env,
  host: string,
  sid: string,
  purpose: SocketHostPurpose,
) => Promise<SocketHostAnswer>;

const askSocketHost: SocketHostCall = (env, host, sid, purpose) =>
  env.AUTH.getByName("auth").socketHost(Date.now(), sid, host, purpose);

let socketHostOverride: SocketHostCall | undefined;

export const socketHostForTests = (next?: SocketHostCall) => {
  socketHostOverride = next;
};

function socketHostCaller(env: Env): SocketHostCall {
  const override = env.DOLLY_TEST === "1" ? socketHostOverride : undefined;

  return override ?? askSocketHost;
}

const Answer = Schema.Struct({ state: Schema.String });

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

export type UpgradeAnswer = "ok" | "refused" | "unavailable";

export async function checkSocketHost(env: Env, sid: string, host: string): Promise<UpgradeAnswer> {
  return Match.value(await ask(env, host, sid, "upgrade")).pipe(
    Match.when("ok", () => "ok" as const),
    Match.when("refused", () => "refused" as const),
    Match.orElse(() => "unavailable" as const),
  );
}

type Group = { readonly sid: string | undefined; readonly sockets: readonly WebSocket[] };

export class SignInGuard {
  private readonly inflight = new Map<
    string,
    Promise<{ verdict: Verdict; startedAt: number; generation: number }>
  >();

  private readonly checked = new WeakMap<WebSocket, number>();
  private lastObservedAt = Number.NEGATIVE_INFINITY;
  private generation = 0;

  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly kind: "agent" | "projects",
  ) {}

  host(): string | undefined {
    return socketHostName(this.kind, this.ctx.id.name);
  }

  send(
    sockets: readonly WebSocket[],
    body: string,
    options: { frame?: boolean; onSent?: (signInIoMs: number) => void } = {},
  ): void {
    for (const group of this.groups(sockets))
      this.deliver(group, body, options.frame === true, options.onSent);
  }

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

  private deliver(
    group: Group,
    body: string,
    frame: boolean,
    onSent?: (signInIoMs: number) => void,
  ): void {
    const key = group.sid ?? "";
    const prior = this.chains.get(key) ?? Promise.resolve();

    const next = prior.then(async () => {
      const signInStartedAt = onSent !== undefined && group.sid !== undefined ? Date.now() : null;
      const deliverable = await this.deliverable(group, frame);

      const now = this.observeClock();
      const signInIoMs = signInStartedAt === null ? 0 : Math.max(0, now - signInStartedAt);

      for (const socket of deliverable) {
        if (group.sid !== undefined && !this.isFresh(socket, now)) {
          closeSignInSockets([socket], UNVERIFIED_CODE, UNVERIFIED_REASON);
          continue;
        }

        try {
          socket.send(body);

          if (onSent !== undefined && socket.readyState === WebSocket.OPEN) onSent(signInIoMs);
        } catch {}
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

  private async deliverable(group: Group, frame: boolean): Promise<readonly WebSocket[]> {
    if (group.sid === undefined) return this.untaggedDeliverable(group);

    const now = this.observeClock();

    if (group.sockets.every((socket) => this.isFresh(socket, now))) return group.sockets;

    const { verdict, startedAt, generation } = await this.check(group.sid);

    if (
      verdict === "ok" &&
      freshCheck(startedAt, this.observeClock()) &&
      generation === this.generation
    ) {
      for (const socket of group.sockets) {
        this.checked.set(socket, generation);
        markChecked(socket, startedAt);
      }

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

    closeSignInSockets(group.sockets, UNVERIFIED_CODE, UNVERIFIED_REASON);

    return [];
  }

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

  private observeClock() {
    const now = Date.now();

    if (now < this.lastObservedAt) this.generation += 1;

    this.lastObservedAt = now;

    return now;
  }

  private isFresh(socket: WebSocket, now: number) {
    return this.checked.get(socket) === this.generation && freshCheck(checkedAtOf(socket), now);
  }

  private check(sid: string) {
    const running = this.inflight.get(sid);

    if (running !== undefined) return running;

    const startedAt = this.observeClock();
    const generation = this.generation;

    const call = ask(this.env, this.host(), sid, "recheck").then((verdict) => ({
      verdict,
      startedAt,
      generation,
    }));

    this.inflight.set(sid, call);
    void call.then(() => {
      if (this.inflight.get(sid) === call) this.inflight.delete(sid);
    });

    return call;
  }
}
