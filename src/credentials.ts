import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { attempt } from "./operations";
import { MODEL_PROVIDERS, type Connected } from "./models";
import type { ChatGPTSignIn } from "./chatgpt-signin";

/** The Codex sign-in's credential slot: its own, beside the connected app's `openai` one. */
export const CODEX_CREDENTIAL = "openai-codex";

/** The same permit protects login, logout, and Pi's rotating-token refresh. */
export class Account extends Context.Service<
  Account,
  Pick<Credentials, "storage" | "get" | "put" | "remove" | "locked">
>()("dolly/Account") {}

export class Credentials implements CredentialStore {
  private readonly permit = Semaphore.makeUnsafe(1);
  constructor(readonly storage: DurableObjectStorage) {}

  locked<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return this.permit.withPermit(effect);
  }

  get = Effect.fn("Account.get")((providerId: string) =>
    attempt("credential.read", () => this.storage.get<Credential>(`credential:${providerId}`)).pipe(
      Effect.map(Option.fromUndefinedOr),
    ),
  );

  put = Effect.fn("Account.put")((providerId: string, credential: Credential) =>
    attempt("credential.write", () => this.storage.put(`credential:${providerId}`, credential)),
  );

  remove = Effect.fn("Account.remove")((providerId: string) =>
    attempt("credential.delete", () => this.storage.delete(`credential:${providerId}`)),
  );

  // Pi requires a Promise-based CredentialStore. Run only at that interop boundary.
  read(providerId: string) {
    return Effect.runPromise(this.get(providerId).pipe(Effect.map(Option.getOrUndefined)));
  }

  list() {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const entries: { providerId: string; type: Credential["type"] }[] = [];

        for (const providerId of MODEL_PROVIDERS) {
          const credential = yield* this.get(providerId);

          if (Option.isSome(credential)) entries.push({ providerId, type: credential.value.type });
        }

        return entries;
      }),
    );
  }

  secrets = Effect.gen({ self: this }, function* () {
    const secrets: string[] = [];

    // Both of ChatGPT's sign-ins hold tokens; either may be the one in the transcript.
    for (const providerId of [...MODEL_PROVIDERS, CODEX_CREDENTIAL]) {
      const credential = Option.getOrUndefined(yield* this.get(providerId));

      if (credential?.type === "oauth") secrets.push(credential.access, credential.refresh);
      else if (credential?.type === "api_key" && credential.key) secrets.push(credential.key);
    }

    return secrets;
  });

  /** Which model subscriptions have a saved credential. */
  connected = Effect.gen({ self: this }, function* () {
    const connected: Connected = { openai: false, anthropic: false, "opencode-go": false };

    for (const providerId of MODEL_PROVIDERS)
      connected[providerId] = Option.isSome(yield* this.get(providerId));

    // ChatGPT's models can run on either sign-in, so either one makes them available.
    connected.openai = connected.openai || Option.isSome(yield* this.get(CODEX_CREDENTIAL));

    return connected;
  });

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) {
    return Effect.runPromise(
      this.locked(
        Effect.gen({ self: this }, function* () {
          const current = yield* this.get(providerId);

          const next = yield* attempt("credential.modify", () =>
            fn(Option.getOrUndefined(current)),
          );

          if (next) yield* this.put(providerId, next);

          return next ?? Option.getOrUndefined(current);
        }),
      ),
    );
  }

  delete(providerId: string) {
    return Effect.runPromise(this.locked(this.remove(providerId)).pipe(Effect.asVoid));
  }
}

/** The credential slot of the sign-in in use for ChatGPT models, or `openai` itself. */
const CHATGPT_PROVIDER = "openai";

/**
 * The store Pi resolves request auth from. Dolly's ChatGPT models all belong to one provider
 * (`openai`), but its two sign-ins store separate credentials, so this answers `openai` with the
 * one the owner's setting selects and writes a refresh back to that same slot. Every other
 * provider is read and written as before.
 */
export function chatgptCredentials(
  credentials: Credentials,
  signIn: () => ChatGPTSignIn,
): CredentialStore {
  const slot = async (providerId: string) => {
    if (providerId !== CHATGPT_PROVIDER || signIn() !== "codex") return providerId;

    const codex = Option.getOrUndefined(await Effect.runPromise(credentials.get(CODEX_CREDENTIAL)));

    return codex ? CODEX_CREDENTIAL : providerId;
  };

  return {
    read: async (providerId) =>
      Option.getOrUndefined(await Effect.runPromise(credentials.get(await slot(providerId)))),
    modify: async (providerId, fn) => credentials.modify(await slot(providerId), fn),
    delete: async (providerId) => credentials.delete(await slot(providerId)),
    list: () => credentials.list(),
  };
}
