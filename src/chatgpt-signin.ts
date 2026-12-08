import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Which ChatGPT sign-in Dolly's ChatGPT models use. Dolly has two ways onto the plan:
 *
 * - "connected-app": Sign in with ChatGPT (chatgpt-login.ts), a connected app on the account that
 *   calls api.openai.com and appears under Connected App Limits in ChatGPT.
 * - "codex": the Codex sign-in (codex-login.ts), the ChatGPT-plan client the Codex CLI uses, which
 *   calls the Codex backend at chatgpt.com/backend-api.
 *
 * Both may be connected at once; this saved choice decides which one requests go out with. The
 * default is the connected app, so an account that only ever signed in there gets exactly what it
 * had before this choice existed. A choice whose credential is signed out falls back to the
 * connected app, so signing out never leaves ChatGPT models pointed at nothing.
 */
export const ChatGPTSignIn = Schema.Literals(["connected-app", "codex"]);

export type ChatGPTSignIn = typeof ChatGPTSignIn.Type;

export const DEFAULT_CHATGPT_SIGNIN: ChatGPTSignIn = "connected-app";

/** Where the owner's choice lives. The credentials themselves are separate (credentials.ts). */
export const CHATGPT_SIGNIN_KEY = "chatgpt:sign-in";

export const CHATGPT_SIGNIN_RULE = 'Expected signIn: "connected-app" or "codex"';

/** `PUT /api/auth/chatgpt/sign-in`: the sign-in ChatGPT models use. */
export const ChatGPTSignInChange = Schema.Struct({ signIn: ChatGPTSignIn });

export type ChatGPTSignInChange = typeof ChatGPTSignInChange.Type;

/** The saved choice; an absent or unreadable value means the connected app, as before. */
export function storedSignIn(value: Schema.Json | undefined): ChatGPTSignIn {
  return Option.getOrElse(
    Schema.decodeUnknownOption(ChatGPTSignIn)(value),
    () => DEFAULT_CHATGPT_SIGNIN,
  );
}

/** The sign-in requests actually use: the owner's choice while its credential is stored. */
export function activeSignIn(
  choice: ChatGPTSignIn,
  connected: { readonly codex: boolean },
): ChatGPTSignIn {
  return choice === "codex" && connected.codex ? "codex" : "connected-app";
}

/** What Settings shows: the owner's choice, and which sign-in is in use right now. */
export type ChatGPTSignInStatus = {
  readonly signIn: ChatGPTSignIn;
  readonly active: ChatGPTSignIn;
};
