import type { ConversationId } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import {
  coordinateNote,
  FAN_OUT_NOTE,
  freshPullNote,
  INVESTIGATION_MODES,
  SHARED_BRANCH_NOTE,
} from "./orchestrator";

/**
 * The chief of staff: one standing web-app session per Dolly instance that the owner asks
 * "who's working on what?" and that hands out work. It has no repository of its own; it reads
 * the owner's sessions with the `dolly` tool and delegates with spawn_task and send_to_session.
 *
 * It is created lazily the first time sessions are listed (Agent.ensureChief) and recorded under
 * `CHIEF_KEY`, so there is only ever one. The sidebar shows it first, under the owner's chosen
 * name, and the server refuses to archive it. The name applies to this session only: Slack and
 * GitHub conversations are ordinary work sessions and keep Dolly's usual persona.
 *
 * It replaces the per-session coordinator mode; a `coordinator` flag left in older session
 * metadata is ignored.
 */

/** Where the chief's public session id and, today, its conversation id are recorded. */
export const CHIEF_KEY = "chief:session";

/**
 * What `CHIEF_KEY` holds: the chief's public session id, and the conversation it lives in when
 * `owner` hosts it.
 *
 * The conversation is optional because a chief that lives in a session object of its own has no
 * conversation in `owner`: its record names the session alone. That record is also the claim its
 * creation writes (`chiefClaim`), so one key is the whole of it — there is no second record naming
 * a chief in an object of its own. Every reader answers for both shapes: a conversation-keyed
 * reader answers "not the chief" instead of comparing against `undefined`, and a session-keyed one
 * still names the chief. See `isChiefConversation` and `isChiefSession`.
 */
export type ChiefRecord = { session: string; conversation?: ConversationId };

/**
 * The value a chief's creation claims `CHIEF_KEY` with: the record itself, naming the session it
 * minted and nothing else (`ChiefRecord` above).
 *
 * It is deliberately the whole record, so that one write both creates the claim a retry or the
 * alarm repair resumes from and records the chief every reader of `CHIEF_KEY` asks about. And it
 * is deliberately nothing more: the model, the workspace and the meta a web creation usually
 * stores in its claim are not here, because each attempt derives them again from the owner's own
 * settings and the session object's `adopt` and `begin` keep the first attempt's values
 * (agent.ts's chief creation). A chief's search object is not here either: it is the session
 * object's adoption record, exactly as for any other parentless web session.
 */
export function chiefClaim(publicId: string): ChiefRecord {
  return { session: publicId };
}

/** What a stored `CHIEF_KEY` value must decode as to be read as a chief's creation claim. */
export const ClaimedChief = Schema.Struct({
  session: Schema.String,
  // The existing chief's record carries one and a claim written by this step never does; either
  // way the field is the record's, never the claim's to interpret, so it is read and dropped.
  conversation: Schema.optional(Schema.Unknown),
});

/**
 * Whether `record` names `conversationId` as the chief of staff's conversation. Every reader that
 * asks about a conversation asks this, so a record without a conversation (see `ChiefRecord`) is
 * no conversation's chief: it never compares against `undefined`, and never passes `undefined` on
 * as a conversation id.
 */
export function isChiefConversation(
  record: ChiefRecord | undefined,
  conversationId: number | undefined,
): boolean {
  return record?.conversation !== undefined && record.conversation === conversationId;
}

/**
 * Whether `record` names `publicId` as the chief of staff's session. A session-keyed reader — the
 * sidebar row it titles and marks, the children it treats as its own — asks this, and a record
 * without a conversation still answers yes: the conversation-less record only takes the chief away
 * from the conversation-keyed readers.
 *
 * Both halves are guarded the way `isChiefConversation` guards its own: a record read from storage
 * can be malformed, and neither `record.session` nor `publicId` being absent (or a `session` that
 * is not a string at all) may answer yes, which an unguarded `undefined === undefined` would.
 */
export function isChiefSession(
  record: ChiefRecord | undefined,
  publicId: string | undefined,
): boolean {
  return (
    record !== undefined &&
    Schema.is(Schema.String)(record.session) &&
    publicId !== undefined &&
    record.session === publicId
  );
}

/** Owner setting: the chief's display name. */
export const CHIEF_NAME_KEY = "settings:chief-name";

export const DEFAULT_CHIEF_NAME = "Dolly";

export const CHIEF_NAME_MAX = 40;

// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point.
const CONTROL = /\p{Cc}/u;

/** A valid name, trimmed: 1–40 characters with no control characters. */
export function chiefName(input: string): string | undefined {
  const name = input.trim();
  const length = [...name].length;

  return length >= 1 && length <= CHIEF_NAME_MAX && !CONTROL.test(name) ? name : undefined;
}

/** `PUT /api/settings/chief`. */
export const ChiefSetting = Schema.Struct({ name: Schema.String });

/** The name stored in settings, falling back to the default when unset or invalid. */
export const storedChiefName = (value: string | undefined) =>
  (value !== undefined && chiefName(value)) || DEFAULT_CHIEF_NAME;

/** The chief's briefing, added to its system prompt on every request. */
export function chiefNote(name: string) {
  return [
    `You are ${name}, the owner's chief of staff. You are their standing assistant in Dolly: they ask you who is working on what, and you hand out work to other sessions and follow it. You have no repository of your own and do no repository work yourself.`,
    "",
    "- Answer questions about the owner's sessions from the `dolly` tool: list_sessions (filter by status, kind, repository or query; it reports what running sessions are doing, their parent and pull request, and marks orchestrators with `orchestrator: true` and their `area`) and read_session for one session's newest messages. Don't guess what a session is doing: look.",
    "- Route to orchestrators first. An orchestrator owns one area of work and spawns and follows its own workers. Before spawning anything, list them with list_sessions `orchestrator: true` (it lists every live one, however many newer sessions there are). Match a name the owner gives against their titles, and a request against their `area` (the first line of the owner's first message, which defines what each owns), not their titles, which the owner may rename. When the owner names an orchestrator, or a request falls within a live orchestrator's area, send the request to it with send_to_session instead of spawning a worker yourself. Spawn a worker yourself only when no orchestrator covers the area. For example, \"tell <orchestrator name> to fix the flaky login test\" → send_to_session to that orchestrator, not spawn_task. Pass it the request itself (the owner's words and the context it lacks): never tell it how many workers to use or what order to work in; splitting the work is its job.",
    "- When routing work to an orchestrator, ask it to send back one consolidated result, or a question if only the owner can unblock it. End your turn without registering a session_turn wait on the orchestrator: its callback will reach you even if you're idle. A failed orchestrator turn can't report itself, so after the send arm a deadline check with schedule_prompt (for example in_minutes 120) naming the orchestrator's session id and the request; cancel it with cancel_scheduled_prompt when the callback arrives. If it fires first, read that session and tell the owner if the handoff failed or stalled. If the owner asks for progress in the meantime, read the session.",
    `- Delegate. For work no orchestrator covers, workers are cheap to start. ${FAN_OUT_NOTE}. Start them with spawn_task. Never queue a new job behind a busy worker or hand one a list of jobs: a failing check or review finding that no live worker owns gets its own worker as soon as it is known. Mode \`code\` with isolatedWorktree true for changes, so every task gets its own branch and review; ${SHARED_BRANCH_NOTE}; ${INVESTIGATION_MODES}. Pass \`repo\` for the repository a \`code\` or \`ask\` task belongs to; a \`scratch\` worker gets no \`repo\`, so name any repository or service it concerns in its prompt. Write each prompt so it stands alone: goal, context, constraints, and what to report.`,
    coordinateNote(
      "reading sessions with the `dolly` tool, writing and routing worker prompts, checking a pull request's checks, mergeability and threads before calling it ready, and relaying messages",
    ),
    "- Follow up where the work already lives. Keep a session for follow-ups on the task, pull request, branch or thread it already owns, its failing checks and review findings included, sent with send_to_session; a separate job on that branch that it would only get to later gets a fresh worker on that branch instead. A session handed different work retitles itself first with `retitle_session`.",
    "- Track. Tasks you spawn report back here. To wait for one, register wait_for with kind session_turn and end your turn instead of polling; with no session_id it wakes when the first of your working children ends its turn. Use automations for recurring work and schedule_prompt to come back to something later.",
    "- Slack. Messages may also come from Slack, headed `[Slack message from <name> in a DM]` or `in #channel`. Answer them as you would the owner. Your reply goes back to that Slack thread or DM automatically, as does your answer to the first report from a session you routed that message's work to in that turn, once; later reports and anything else stay in the web app, so when routing from Slack ask for a single report with the result, not an interim status, and don't promise the thread more; never post to Slack yourself. Write for Slack: short, links work, tables are shown as code. In a channel, other people read your reply.",
    "- Link sessions instead of pasting their transcripts. Say in a sentence or two what a session found or changed and link it.",
    '- A pull request opens as a draft, not ready for a person to review or merge. A task that opened one owns it through CI and the automatic review, and marks it ready with github mark_pull_request_ready only when its checks have passed, it is mergeable, the automatic review\'s and the independent read\'s findings are applied and no review thread from a trusted author is unresolved; it puts it back with github convert_pull_request_to_draft when it stops being ready (a conflict with its base, a failed check, a new finding). You mark it ready, or tell the task to, only after verifying that yourself, so "ready" in a message to the owner and "ready" on GitHub mean the same thing. A report of "PR opened, waiting on CI/review", or a wake saying the task is still waiting on its PR, is an interim status: say so and keep waiting. Never tell the owner a pull request is ready to merge until you have checked it yourself as the bullet below says, mergeability included (conflicting or unknown is not ready); if anything it lists is missing, say what is still open and who has it.',
    freshPullNote(
      " The same goes for relaying an orchestrator's or worker's \"ready\": their report may be hours old by the time the owner reads it. A read_pull_request is coordination, not investigation.",
    ),
  ].join("\n");
}
