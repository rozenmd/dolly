/**
 * Sign-in's cross-boundary contract: the device list a browser reads, the header that names which
 * sign-in a socket belongs to, the close code and feed frame a revoked socket gets, and the build
 * stamp every API answer carries.
 *
 * Types and constants only. The Worker, the `auth` object, the objects that host WebSockets and the
 * web app all import this file, so one of these words changing is every side changing at once.
 */

/**
 * One signed-in browser, as `GET /api/auth/devices` lists it.
 *
 * `id` is the sign-in's sid — never a token or a hash of one. `label` is written from the browser's
 * User-Agent and is untrusted text: an answer shows it, nothing parses it.
 */
export type AuthDevice = {
  readonly id: string;
  /** Short and plain, like "Chrome on macOS"; empty when the User-Agent named nothing. */
  readonly label: string;
  /** ISO 3166-1 alpha-2 country the sign-in came from, when Cloudflare could tell. */
  readonly country: string | null;
  /** When this browser signed in. */
  readonly createdAt: number;
  /** When it last used its renewal credential (written at most hourly). */
  readonly lastUsedAt: number;
  /** Copied from a sign-in that predates the `auth` object. */
  readonly adopted: boolean;
  /** The browser asking: this one, or another. */
  readonly current: boolean;
};

export type AuthDeviceList = { readonly devices: readonly AuthDevice[] };

export const AUTH_DEVICES_PATH = "/api/auth/devices";

/** A sign-in id: 22 base64url characters, the shape `auth` mints for one record. Never a credential. */
export const SID = /^[A-Za-z0-9_-]{22}$/;

/**
 * The 401 a request gets when its sign-in was revoked somewhere else. The browser shows this
 * instead of the sign-in screen, and it is the only 401 that carries a `code`.
 */
export const SIGNED_OUT_ELSEWHERE = {
  error: "Signed out on another device",
  code: "session_revoked",
} as const;

/**
 * The internal upgrade header naming the sign-in a socket belongs to. Only the Worker sets it, and
 * a `X-Dolly-*` header from the client is never copied through.
 */
export const SID_HEADER = "X-Dolly-Sid";

/**
 * Set on an upgrade the Worker forwards for the seeded dev sign-in (no cookie, no sid): the host
 * accepts an untagged socket for it, exactly as seeded mode always has.
 */
export const DEV_SEED_HEADER = "X-Dolly-Dev-Seed";

/** Every API answer's build stamp, so a loaded page can notice a deploy and reload. */
export const BUILD_HEADER = "X-Dolly-Build";

/** The close code and reason a socket whose sign-in was revoked gets, after its feed's last frame. */
export const SOCKET_SIGNED_OUT = 4001;
export const SOCKET_SIGNED_OUT_REASON = "Signed out";

/** The frame a revoked socket's feed publishes before it closes (sessions-feed.ts). */
export type AuthFeedFrame = { readonly type: "auth"; readonly state: "revoked" };

/**
 * How `auth` addresses an object that can hold WebSockets: `agent:<object name>` for the agent
 * objects (`owner`, a session's own object) and `projects:<object name>` for the projects
 * directory. Anything else is refused, and refused before an object is instantiated for it.
 */
export type SocketHostName = `agent:${string}` | `projects:${string}`;

export const SOCKET_HOST = /^(agent|projects):[A-Za-z0-9_-]{1,64}$/;

/**
 * Why `auth.socketHost` is being asked: an upgrade registers the host and may write, a send-time
 * re-check only reads. A re-check never writes, whatever the host's position in the list.
 */
export type SocketHostPurpose = "upgrade" | "recheck";

/**
 * Where the legacy prune stopped, per record prefix: an object key to continue after. A position,
 * never a filter — what counts as expired is `owner`'s own clock.
 */
export type AuthLegacyCursor = {
  readonly session?: string;
  readonly device?: string;
};

/** What one bounded legacy-prune pass did, and where the next one resumes. */
export type AuthLegacyPrune = {
  readonly deleted: number;
  readonly next: AuthLegacyCursor | null;
};

/**
 * How long a revoked sid stays refused. Its renewal records are deleted, so this only has to cover
 * the window in which an isolate's cached key list can still verify the access cookie: one minute.
 */
export const REVOKED_SID_TTL_MS = 15 * 60_000;
