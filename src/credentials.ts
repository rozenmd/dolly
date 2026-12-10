import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { attempt } from "./operations";
import { MODEL_PROVIDERS, type Connected } from "./models";

/**
 * The Codex sign-in's credential slot. That sign-in was reverted, so nothing reads this as a
 * provider, but an account that used it can still hold its OAuth token in storage: its secrets stay
 * in the redaction list so no transcript or session tail can return them.
 */
const RETIRED_CODEX_CREDENTIAL = "openai-codex";

/** The same permit protects login, logout, and Pi's rotating-token refresh. */
export class Account extends Context.Service<
  Account,
  Pick<Credentials, "storage" | "get" | "put" | "remove" | "locked">
>()("dolly/Account") {}

export class Credentials implements CredentialStore {
  private readonly permit = Semaphore.makeUnsafe(1);
  constructor(
    readonly storage: DurableObjectStorage,
    /**
     * Called before and after every write of a credential, so a redaction list `owner` keeps in
     * memory (redaction-secrets.ts) is never missing a secret this object has stored. Defaults to
     * nothing: a store built outside `owner` has no list to keep.
     */
    private readonly changed: () => void = () => {},
  ) {}

  /**
   * Run a credential write, dropping the redaction list on both sides: the first so a list being
   * loaded now is not kept, the second so one loaded while the write was in flight is not either.
   */
  private async write<A>(write: () => Promise<A>): Promise<A> {
    this.changed();

    try {
      return await write();
    } finally {
      this.changed();
    }
  }

  locked<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return this.permit.withPermit(effect);
  }

  get = Effect.fn("Account.get")((providerId: string) =>
    attempt("credential.read", () => this.storage.get<Credential>(`credential:${providerId}`)).pipe(
      Effect.map(Option.fromUndefinedOr),
    ),
  );

  put = Effect.fn("Account.put")((providerId: string, credential: Credential) =>
    attempt("credential.write", () =>
      this.write(() => this.storage.put(`credential:${providerId}`, credential)),
    ),
  );

  remove = Effect.fn("Account.remove")((providerId: string) =>
    attempt("credential.delete", () =>
      this.write(() => this.storage.delete(`credential:${providerId}`)),
    ),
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

    // One batched read: `owner` runs this on every facts push it redacts on receipt and for every
    // session object's borrow, and the four keys were four separate storage gets.
    const ids = [...MODEL_PROVIDERS, RETIRED_CODEX_CREDENTIAL];

    const stored = yield* attempt("credential.read", () =>
      this.storage.get<Credential>(ids.map((providerId) => `credential:${providerId}`)),
    );

    for (const providerId of ids) {
      const credential = stored.get(`credential:${providerId}`);

      // Rows are validated where they are read for use (Credentials.get); the redaction list only
      // needs the token fields, never a decoded credential.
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
