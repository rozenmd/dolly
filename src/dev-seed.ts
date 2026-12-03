import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type EntryDraft,
} from "@earendil-works/pi-durable";
import { attachmentPath, filesNote } from "./attachment-files";
import { documentBlock } from "./document-block";
import type { Env } from "./env";

/**
 * Local development only (`DOLLY_DEV_SIGNED_IN=1 pnpm dev:sandbox`): every request is signed in
 * as a seeded owner, without a cookie, and one session with a short transcript is seeded, so a
 * preview browser (which sends no cookies) can render signed-in pages. Needs both bindings, and
 * only test/worker/vite.config.ts can set DEV_SIGNED_IN; the production config sets
 * ACCESS_LOCAL_DEV to "false" and declares no DEV_SIGNED_IN (scripts/config.test.mjs).
 */
export const devSignedIn = (env: Env) =>
  env.ACCESS_LOCAL_DEV === "true" && env.DEV_SIGNED_IN === "true";

export const DEV_OWNER = { id: 1, login: "octocat" } as const;

/** Presentation-only GitHub status for the local seed. Never stored as an App or credentials. */
export const DEV_GITHUB_APP = {
  connected: true,
  owner: DEV_OWNER.login,
  appSlug: "dolly-dev",
  installUrl: "https://example.invalid/dolly-dev/install",
  settingsUrl: "https://example.invalid/dolly-dev/settings",
  ingress: null,
  senders: [],
} as const;

export const DEV_SESSION_TITLE = "Seeded dev session";

const usage: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistant = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-codex-responses",
  provider: "openai",
  model: "gpt-6-luna",
  usage,
  stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
  timestamp,
});

/**
 * The seeded transcript: a prompt, a shell call and its output, and an answer, then a prompt with
 * an attached PDF and its answer.
 */
export function devTranscript(now: number): EntryDraft[] {
  return [
    {
      kind: UserEntry.kind,
      model: [{ role: "user", content: "List the files in the repository root.", timestamp: now }],
    },
    {
      kind: AssistantEntry.kind,
      model: [
        assistant(
          [
            { type: "text", text: "I'll list them." },
            { type: "toolCall", id: "call_dev_1", name: "shell", arguments: { command: "ls" } },
          ],
          now + 1_000,
        ),
      ],
    },
    {
      kind: ToolResultEntry.kind,
      data: { diagnostics: [] },
      model: [
        {
          role: "toolResult",
          toolCallId: "call_dev_1",
          toolName: "shell",
          content: [{ type: "text", text: "README.md\npackage.json\nsrc\nweb" }],
          isError: false,
          timestamp: now + 2_000,
        },
      ],
    },
    {
      kind: AssistantEntry.kind,
      model: [
        assistant(
          [
            {
              type: "text",
              text: "The root holds `README.md`, `package.json`, `src/` (the Worker) and `web/` (the web app).",
            },
          ],
          now + 3_000,
        ),
      ],
    },
    {
      kind: UserEntry.kind,
      model: [
        {
          role: "user",
          content: [
            { type: "text", text: "Does the README match this design doc?" },
            documentBlock({
              name: "design-doc.pdf",
              pages: 3,
              reference: `r2://documents/pdf/${"0".repeat(64)}`,
            }),
            filesNote([
              {
                name: "usage.csv",
                size: 18_432,
                path: attachmentPath("1".repeat(64), "usage.csv"),
              },
              {
                name: "server-logs.tar.gz",
                size: 2_621_440,
                path: attachmentPath("2".repeat(64), "server-logs.tar.gz"),
              },
            ]),
          ],
          timestamp: now + 4_000,
        },
      ],
    },
    {
      kind: AssistantEntry.kind,
      model: [
        assistant(
          [{ type: "text", text: "Yes: both describe Dolly as coding agents on Cloudflare." }],
          now + 5_000,
        ),
      ],
    },
  ];
}
