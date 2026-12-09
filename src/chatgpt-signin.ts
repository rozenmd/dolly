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
 * Both may be connected at once, and this saved choice decides between them — but only while both
 * credentials are stored: an account with one connected uses that one. The default is the connected
 * app, so an account that only ever signed in there gets exactly what it had before this choice
 * existed. Signing one out falls back to the other, so ChatGPT models are never left pointed at a
 * credential that is gone.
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

/** The two credential slots. The Codex one lives in credentials.ts's store. */
export const CHATGPT_CREDENTIAL = "openai";
export const CODEX_CREDENTIAL = "openai-codex";

/** The saved choice; an absent or unreadable value means the connected app, as before. */
export function storedSignIn(value: Schema.Json | undefined): ChatGPTSignIn {
  return Option.getOrElse(
    Schema.decodeUnknownOption(ChatGPTSignIn)(value),
    () => DEFAULT_CHATGPT_SIGNIN,
  );
}

/**
 * The sign-in requests actually use. An account with only one credential connected uses that one,
 * whatever is saved: the saved choice only decides when both are connected, so a Codex-only
 * account is not left pointed at a credential it does not have. With neither connected the choice
 * is answered, so a model that needs ChatGPT still reports that it must be connected.
 */
export function activeSignIn(
  choice: ChatGPTSignIn,
  connected: { readonly app: boolean; readonly codex: boolean },
): ChatGPTSignIn {
  if (connected.app && connected.codex) return choice;

  if (connected.codex) return "codex";

  return "connected-app";
}

/** What Settings shows: the owner's choice, and which sign-in is in use right now. */
export type ChatGPTSignInStatus = {
  readonly signIn: ChatGPTSignIn;
  readonly active: ChatGPTSignIn;
};
