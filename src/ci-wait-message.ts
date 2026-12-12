
const LABEL = /^\[(CI wait|Session wait|Shell job) ([^\s:\]]+): ([^\n\]]+)\]\n\n/;

const LABEL_KINDS = {
  "CI wait": "ci",
  "Session wait": "session_turn",
  "Shell job": "shell_job",
} as const;

const PREAMBLE =
  "A background wait you registered with wait_for has finished. This is system context, not a message from the user.";

const CLOSING =
  "If this leaves nothing you can act on (checks still running, or waiting on a person), don't restate earlier status: reply in one short line, call wait_for again only if you still need to, and end your turn.";

export const CI_WAIT_OUTCOMES = ["passed", "failed", "closed", "timed_out", "finished"] as const;

export type CiWaitOutcome = (typeof CI_WAIT_OUTCOMES)[number];

export function ciWaitMessage(
  id: string,
  wake: { outcome: CiWaitOutcome; headline: string; detail: string; prompt: string },
) {
  return [
    `[CI wait ${id}: ${wake.outcome} · ${wake.headline.replaceAll(/[\n\]]/g, " ")}]`,
    PREAMBLE,
    `Trigger: ${wake.detail}`,
    `Continue with: ${wake.prompt}`,
    CLOSING,
  ].join("\n\n");
}

export function sessionWaitMessage(
  id: string,
  wake: { outcome: CiWaitOutcome; headline: string; detail: string; prompt: string },
) {
  return [
    `[Session wait ${id}: ${wake.outcome} · ${wake.headline.replaceAll(/[\n\]]/g, " ")}]`,
    PREAMBLE,
    `Trigger: ${wake.headline.replaceAll("\n", " ")}`,
    wake.detail,
    `Continue with: ${wake.prompt}`,
    CLOSING,
  ].join("\n\n");
}

const SHELL_JOB_PREAMBLE =
  "A shell command you ran has finished in the background. This is system context, not a message from the user.";

const SHELL_JOB_CLOSING =
  "Other background commands report separately when they finish. If this one leaves nothing to act on, reply in one short line and end your turn.";

export function shellJobMessage(
  id: string,
  wake: { outcome: CiWaitOutcome; headline: string; detail: string; prompt: string },
) {
  return [
    `[Shell job ${id}: ${wake.outcome} · ${wake.headline.replaceAll(/[\n\]]/g, " ")}]`,
    SHELL_JOB_PREAMBLE,
    `Trigger: ${wake.headline.replaceAll("\n", " ")}`,
    wake.detail,
    `Continue with: ${wake.prompt}`,
    SHELL_JOB_CLOSING,
  ].join("\n\n");
}

export function parseCiWaitMessage(text: string) {
  const match = LABEL.exec(text);

  if (!match) return undefined;

  const label = match[3] ?? "";
  const split = label.indexOf(" · ");
  const outcome = CI_WAIT_OUTCOMES.find((value) => value === label.slice(0, split));

  if (split < 0 || !outcome) return undefined;

  const sections = text.slice(match[0].length).split("\n\n");

  const field = (prefix: string) =>
    sections.find((section) => section.startsWith(prefix))?.slice(prefix.length) ?? "";

  const kind = Object.entries(LABEL_KINDS).find(([prefix]) => prefix === match[1])?.[1] ?? "ci";

  const start = sections.findIndex((section) => section.startsWith("Trigger: "));
  const end = sections.findLastIndex((section) => section.startsWith("Continue with: "));

  return {
    kind,
    id: match[2] ?? "",
    outcome,
    headline: label.slice(split + 3),
    trigger:
      kind !== "ci" && start >= 0 && end > start
        ? sections.slice(start + 1, end).join("\n\n")
        : field("Trigger: "),
    prompt: end >= 0 ? (sections[end]?.slice("Continue with: ".length) ?? "") : "",
  };
}
