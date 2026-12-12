import {
  defineDoc,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Page,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { OWNER_INPUTS_DOC } from "./queue";
import * as Schema from "effect/Schema";
import {
  AutomationPatch,
  MIN_INTERVAL_MINUTES,
  NewAutomation,
  type AutomationView,
} from "./automations";

export const AUTOMATION_TOOL_NAME = "automations";

export const AUTOMATION_TOOL_TURN_REFUSAL =
  "The automations tool acts only on a message the owner typed in the web app, and this turn was started by something else (a Slack message, a review handoff, a scheduled prompt, a CI result or another session's message). Ask the owner to request the change in a message of their own, or in Settings > Automations.";

export const OWNER_INPUTS_KEPT = 50;

export const OwnerInputDoc = defineDoc<{ submissions: SubmissionId[] }>({
  kind: OWNER_INPUTS_DOC,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ submissions: [] }),
  checkpointWhen: () => false,
});

export async function unanswered(
  page: (cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>,
  limit = 500,
) {
  const inputs: EntryId[] = [];
  let cursor: Cursor | undefined;
  let scanned = 0;

  do {
    const { items, next } = await page(cursor);

    for (const entry of items)
      for (const message of [...(entry.model ?? [])].reverse()) {

        if (message.role === "user" && (entry.kind === "pi.user" || !entry.kind.startsWith("pi.")))
          inputs.push(entry.id);

        else if (
          message.role === "assistant" &&
          message.stopReason === "stop" &&
          !message.content.some((block) => block.type === "toolCall") &&
          message.content.some((block) => block.type === "text" && block.text.trim() !== "")
        )
          return inputs;
      }

    scanned += items.length;
    cursor = next;
  } while (cursor && scanned < limit);

  return cursor ? undefined : inputs;
}

export const AUTOMATION_TOOL_REFUSAL =
  "The automations tool is only available in sessions the owner starts from the web app. Automation runs, sessions spawned by another session, read-only sessions, and Slack or GitHub threads can't list or change automations.";

const Field = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

export const AutomationToolInput = Schema.Struct({
  action: Schema.Literals(["list", "read", "create", "update", "delete", "run"]),
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  schedule: Field(Schema.String),
  timeZone: Field(Schema.String),
  runAt: Field(Schema.String),
  event: Field(Schema.Literal("pull_request")),
  enabled: Schema.optional(Schema.Boolean),
  readOnly: Schema.optional(Schema.Boolean),
  repository: Field(Schema.String),
  ref: Schema.optional(Schema.String),
  model: Field(Schema.String),
  mcpServers: Schema.optional(Schema.Array(Schema.String)),
                                                                       
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  webhook: Schema.optional(Schema.Boolean),
});

export type AutomationToolInput = typeof AutomationToolInput.Type;

export type AutomationToolResult = Schema.Json;

export const automationToolDescription = `Manage the owner's automations (Settings > Automations): saved prompts that each start a FRESH session, with no memory of this one, on a cron schedule, once at a set time, when run by hand, or for each pull request. Use them for recurring or unattended work ("every weekday at 9 list stale PRs", "nightly dependency check"); use schedule_prompt instead to continue THIS session later. Actions: list (each automation with the start of its prompt and its latest run); read {id, offset?} (the automation and its recent runs, with its prompt in pages: when promptNext is set, read again with offset: promptNext for the rest); create {name, prompt, and schedule (five-field cron, at most every ${MIN_INTERVAL_MINUTES} minutes) with timeZone (IANA, default UTC), or runAt (ISO 8601 with an offset), or event "pull_request" to be the automatic pull request review (its prompt is the review instructions; it runs read-only on each pull request an allowed sender or a dolly session opens, marks ready or pushes to, with no schedule, repository or MCP servers; only one may exist), or neither for run-by-hand only; optional repository (owner/repo) and ref (a branch; give the repository with it, also on update), readOnly (needs a repository; runs only read and report), model, mcpServers (names from Settings > Connections that runs may use; none by default), webhook (true gives it a secret URL that starts a run with the request body as the event, false revokes it; the owner copies the URL from Settings > Automations, you never see it), enabled}; update {id, any create field; null clears schedule, timeZone, runAt, event, repository or model}; delete {id}; run {id} starts a run now and returns its session id (not for a pull_request automation). Write the prompt for a reader with no context: the repository, what to check, what to produce, and what not to do. Confirm the schedule and time zone with the user when they are ambiguous. Only in sessions the owner starts from the web app.`;

function payload(input: AutomationToolInput) {
  const { repository, ref } = input;

  return {
    name: input.name,
    prompt: input.prompt,
    schedule: input.schedule,
    timeZone: input.timeZone,
    runAt: input.runAt,
    event: input.event,
    enabled: input.enabled,
    readOnly: input.readOnly,
    model: input.model,
    mcpServers: input.mcpServers,
    webhook: input.webhook,
    workspace: repository ? { repository, ...(ref && { ref }) } : repository,
  };
}

function decode<A, I>(
  schema: Schema.Codec<A, I>,
  input: AutomationToolInput,
  hint: string,
): { value: A } | { error: string } {
                                                                                      
  if (input.ref !== undefined && !input.repository)
    return {
      error: "ref needs the repository it is a branch of: give repository and ref together",
    };
  const body = payload(input);

  try {
    return { value: Schema.decodeUnknownSync(schema)(body) };
  } catch (error) {
    return { error: `${hint}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export const newAutomation = (
  input: AutomationToolInput,
): { value: typeof NewAutomation.Type } | { error: string } =>
  decode(NewAutomation, input, "create needs a name and a prompt");

export const automationPatch = (
  input: AutomationToolInput,
): { value: typeof AutomationPatch.Type } | { error: string } =>
  decode(AutomationPatch, input, "update needs at least one field to change");

export function forModel({ webhookPath, ...automation }: AutomationView) {
  return { ...automation, webhook: webhookPath !== undefined };
}

export const TOOL_OUTPUT_BYTES = 45_000;

export const LIST_PROMPT_CHARS = 160;

const RUN_TEXT_CHARS = 200;

const READ_RUNS = 10;
const READ_HOSTS = 20;

const bytes = <T>(value: T) => new TextEncoder().encode(JSON.stringify(value)).length;

const cut = (text: string, chars: number) =>
  text.length > chars ? `${text.slice(0, chars)}…` : text;

type Listed = ReturnType<typeof forModel>;

function listedAutomation(automation: Listed) {
  const [last] = automation.runs;

  return {
    id: automation.id,
    name: automation.name,
    enabled: automation.enabled,
    readOnly: automation.readOnly,
    webhook: automation.webhook,
    ...(automation.schedule !== undefined && { schedule: automation.schedule }),
    ...(automation.timeZone !== undefined && { timeZone: automation.timeZone }),
    ...(automation.runAt !== undefined && { runAt: automation.runAt }),
    ...(automation.event !== undefined && { event: automation.event }),
    ...(automation.nextRunAt !== undefined && { nextRunAt: automation.nextRunAt }),
    ...(automation.workspace && { repository: automation.workspace.repository }),
    prompt: cut(automation.prompt, LIST_PROMPT_CHARS),
    ...(last && {
      lastRun: {
        trigger: last.trigger,
        status: last.status,
        at: last.at,
        ...(last.sessionId !== undefined && { sessionId: last.sessionId }),
      },
    }),
  };
}

export function listOutput(automations: readonly Listed[]) {
  const full = {
    automations: automations.map(listedAutomation),
    note: "Prompts are cut short and only the latest run is shown; read an id for the rest.",
  };

  if (bytes(full) <= TOOL_OUTPUT_BYTES) return full;

  return {
    automations: automations.map(({ id, name, enabled }) => ({ id, name, enabled })),
    note: "Too many details to list them all; read an id for the rest.",
  };
}

export function readOutput(automation: Listed, offset = 0) {
  const { prompt, runs, workspace, ...definition } = automation;
  const hosts = workspace?.networkHosts ?? [];

  const rest = {
    ...definition,
    ...(workspace && {
      workspace: {
        repository: workspace.repository,
        ...(workspace.ref !== undefined && { ref: workspace.ref }),
        ...(hosts.length > 0 && { networkHosts: hosts.slice(0, READ_HOSTS) }),
        ...(hosts.length > READ_HOSTS && { networkHostsTotal: hosts.length }),
      },
    }),
    runs: runs.slice(0, READ_RUNS).map((run) => ({
      ...run,
      ...(run.summary !== undefined && { summary: cut(run.summary, RUN_TEXT_CHARS) }),
      ...(run.error !== undefined && { error: cut(run.error, RUN_TEXT_CHARS) }),
    })),
    ...(runs.length > READ_RUNS && { runsTotal: runs.length }),
    promptLength: [...prompt].length,
  };

  const characters = [...prompt];
  const start = Math.min(Math.max(0, Math.trunc(offset)), characters.length);
  const budget = TOOL_OUTPUT_BYTES - bytes(rest) - 200;
  let low = 0;
  let high = characters.length - start;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);

    if (bytes(characters.slice(start, start + middle).join("")) <= budget) low = middle;
    else high = middle - 1;
  }

  const next = start + low;

  return {
    ...rest,
    prompt: characters.slice(start, next).join(""),
    ...(start > 0 && { promptOffset: start }),
    ...(next < characters.length && {
      promptNext: next,
      note: "The prompt continues: read again with offset set to promptNext for the rest.",
    }),
  };
}

export function savedOutput(automation: Listed) {
  const page = readOutput({
    ...automation,
    prompt: cut(automation.prompt, LIST_PROMPT_CHARS),
    runs: automation.runs.slice(0, 1),
  });

  return {
    ...page,
    promptLength: [...automation.prompt].length,
    note: "Saved. The prompt is cut short here; read the id for all of it.",
  };
}
