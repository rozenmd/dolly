export type AuthDevice = {
  readonly id: string;
  readonly label: string;
  readonly country: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly adopted: boolean;
  readonly current: boolean;
};

export type AuthDeviceList = { readonly devices: readonly AuthDevice[] };

export const AUTH_DEVICES_PATH = "/api/auth/devices";

export const SID = /^[A-Za-z0-9_-]{22}$/;

export const SIGNED_OUT_ELSEWHERE = {
  error: "Signed out on another device",
  code: "session_revoked",
} as const;

export const SID_HEADER = "X-Dolly-Sid";

export const DEV_SEED_HEADER = "X-Dolly-Dev-Seed";

export const BUILD_HEADER = "X-Dolly-Build";

export const SOCKET_SIGNED_OUT = 4001;
export const SOCKET_SIGNED_OUT_REASON = "Signed out";

export type AuthFeedFrame = { readonly type: "auth"; readonly state: "revoked" };

export type SocketHostName = `agent:${string}` | `projects:${string}`;

export const SOCKET_HOST = /^(agent|projects):[A-Za-z0-9_-]{1,64}$/;

export type SocketHostPurpose = "upgrade" | "recheck";

export type AuthLegacyCursor = {
  readonly session?: string;
  readonly device?: string;
};

export type AuthLegacyPrune = {
  readonly deleted: number;
  readonly next: AuthLegacyCursor | null;
};

export const REVOKED_SID_TTL_MS = 15 * 60_000;

export const SIGN_IN_FRESH_MS = 60_000;

export async function waitForSignIn<T extends PromiseLike<unknown>>(
  call: T,
  timeoutMs: number,
): Promise<Awaited<T> | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });

    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
