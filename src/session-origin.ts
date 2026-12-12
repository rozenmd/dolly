/**
 * `owner`'s own record that it created a session in an object of its own, with no parent:
 * `session-origin:<public id>` → `{ kind, orchestrator?, at }` for a web-app session, or
 * `{ kind: "automation", automationId, at }` for a run of an automation.
 *
 * Every other session in its own object was spawned for a parent, so `child-parent:<public id>` is
 * the record that says where it came from (and is the only authorization `owner` had for its
 * facts push). A session `owner` starts itself — the web app is the only such path — has no parent
 * at all, so that key says nothing about it, and this is the record that does: what kind of session
 * it is, whether it was started as an orchestrator, and when `owner` created it.
 *
 * It is written once, by the creation path, in the one write that brings the session into being —
 * the put that also records the session's home (`home:<public id>`), plus whatever else that kind of
 * creation keeps there (a web creation's claim and open marker, a run's marker and the routing
 * flag). A record never precedes the session it describes, and nothing rewrites it: a creation that
 * dies before that put leaves no session and no record, and a retried create finds its claim and
 * writes nothing twice.
 *
 * Two creation paths write it, each behind its own switch of `settings:session-objects`:
 *
 * - a session the owner starts: `owner.createWebSession` → `createSessionObjectNow` (agent.ts),
 *   reached by `POST /api/sessions` through `startSession` when that start's kind's switch is on —
 *   `web` for a plain start, `orchestrator` for one started as an orchestrator;
 * - a run of an automation: `Agent.startAutomationRun` → `finishAutomationRun` (agent.ts), when the
 *   `automation` switch is on. Its put also records the run's open marker
 *   (`create-open:run:<automation id>:<run key>`), which is how a creation that dies before it
 *   publishes is finished later instead of being started again.
 *
 * A start or a run whose switch is off is hosted in `owner` and writes no such record.
 *
 * The readers split in two, and only the first group refuses a record of a kind it does not accept:
 *
 * - **Permission readers**, which decide what a session may do or reach with another. All of them
 *   accept the `automation` shape, each where it accepts the web origin a run `owner` hosts reads as
 *   on main (such a run is an ownerless conversation with no GitHub or Slack thread, so
 *   `sessionOrigin` answers `{kind:"web"}` for it): the MCP scope (`workerScope`, which reads the
 *   automation's own `mcpServers` from `owner`'s `AutomationDoc`, so a run in an object of its own
 *   gets exactly the servers an `owner`-hosted run of the same automation gets), the origin walk
 *   (`hostedFrom`, which reports the automation origin), `originMayReadSessions` (the `dolly` tool's
 *   session reads), `webRooted` (`statusFrom`/`waitFrom`'s widest leg), `deliverFrom`'s sender leg,
 *   and `homedTarget` and `deliverFrom`'s target leg (which decode the record themselves through
 *   `StoredCreatedSessionOrigin` in agent.ts). `ownerAutomations` is the one that still accepts the
 *   `web` shape alone (`StoredSessionOrigin`), so the `automations` tool is refused to a run.
 *   `sessionOrigin` itself never reads this record: it answers for a conversation in `owner`, and a
 *   session in an object of its own has none there. `statusInHomedObject` — the read `statusFrom` and
 *   `task_status` share — never reads it either: a target is placed by its `home:` and the two family
 *   edges, so the target's own kind decides nothing there.
 * - **Presence readers**, which only need to know that `owner` created this session itself, take any
 *   record it finds, whatever the kind: `sessionFacts` (the push is accepted, and its row is marked
 *   as its own workspace), `publishRemote` (the creator's evidence for publishing it), `rowOrigin`
 *   (`RowOrigin.ownWorkspace`), `remoteOwnWorkspace` (a workspace still on its way) and
 *   `createChildForSessionObject` (a parentless session is at the top of a tree: depth 0). A run of an
 *   automation relies on all five as they are: its row states its own workspace, its creator publishes
 *   it, and it spawns at the top of a tree of its own.
 *
 * The checks it is read by, and nothing else:
 *
 * - the facts push (`Agent.sessionFacts`): a push is accepted when its id has a `home:` naming its
 *   own object and either a recorded parent or this record; and this record is what tells the push
 *   that the session has no parent, so the workspace its row states is its own
 *   (`SessionFacts.ownWorkspace`) — and, when it says `orchestrator: true`, that the row is listed
 *   as an orchestrator (with the `area` it states), which no push can decide for itself;
 * - the publication step (`Agent.publishRemote`): a parentless session is published by its creator,
 *   because no parent's registry holds it;
 * - the origin walk (`Agent.hostedFrom`): a parentless session's origin is the one recorded here;
 * - the row origin (`Agent.rowOrigin`): a parentless session's row keeps the workspace it states,
 *   because this record says no parent decides it (`RowOrigin.ownWorkspace`).
 *
 * `owner` trusts this record rather than the caller for the same reason it trusts `child-parent:`:
 * Durable Object RPC carries no caller identity. It is `owner`'s own storage, written only by
 * `owner`, so it is evidence; a push's `kind` field, which comes from whoever called, is not (a
 * parentless session's record kind is built from this value, never from the push).
 *
 * The value names no conversation id, title, model or secret: a session is named by its public id
 * everywhere it appears, and `at` is `owner`'s clock.
 */

import type { PublicSessionId } from "./session-id";

/** `owner`'s prefix for a session it created itself, with no parent. */
export const SESSION_ORIGIN_PREFIX = "session-origin:";

/**
 * The key that record is stored under (`session-origin:<public id>`). Written by the creation put,
 * read by `owner`'s own checks above; it is not a session directory record and nothing builds one
 * from it.
 */
export function sessionOriginKey(publicId: PublicSessionId): string {
  return `${SESSION_ORIGIN_PREFIX}${publicId}`;
}

/**
 * A session `owner` created in an object of its own, as `owner` recorded it.
 *
 * `kind` is the creation path that made it, in the same vocabulary the directory record uses
 * (session-directory.ts): `web` is a session the owner started, and the only path that can start
 * one without a parent today. A kind is added here with its creation path, never inferred.
 *
 * `orchestrator` is present only for a session started as one (orchestrator.ts), and `at` is when
 * `owner` created it, from its own clock — the instant the directory record written from the
 * session's first push carries.
 *
 * `automation` is the second shape: a run of an automation, in an object of its own, recorded with
 * the automation's own id — the id its document in `AutomationDoc` has, never a conversation. Only
 * the run's own creation writes one, and only while the `automation` switch is on; every permission
 * reader accepts it where it accepts the web origin a run `owner` hosts reads as, and the ones that
 * only ask whether `owner` created the session itself accept it as they accept any value (agent.ts's
 * `originFromRecord` lists both groups).
 */
export type SessionOriginRecord =
  | {
      /** What kind of session `owner` created: a web-app session (`kind: "web"`), today the only one. */
      kind: "web";
      /** Started as an orchestrator: listed under the chief of staff (orchestrator.ts). */
      orchestrator?: true;
      /** Epoch ms, from `owner`'s clock, when the session was created. */
      at: number;
    }
  | {
      /** A run of an automation in an object of its own: written by that run's creation. */
      kind: "automation";
      /** The automation's id, as its run's document stores it (`AutomationProvenance.automationId`). */
      automationId: string;
      /** Epoch ms, from `owner`'s clock, when the run's session was created. */
      at: number;
    }
  | {
      kind: "github";
      review: boolean;
      at: number;
    };

/** What a creation knows when it records this: the rest is derived here, once. */
export type SessionOriginEntry =
  | {
      /** The kind the creation path decided (`Agent`'s `SessionCreation.kind`). */
      kind: "web";
      /** `input.orchestrator` on a web-app start. */
      orchestrator?: boolean;
      at: number;
    }
  | {
      /** A run of an automation: the kind only an automation's own creation path decides. */
      kind: "automation";
      /** The automation it is a run of. */
      automationId: string;
      at: number;
    }
  | {
      kind: "github";
      review: boolean;
      at: number;
    };

/**
 * The value for one creation, encoded for storage: an optional field is written only when it is
 * known, so the stored record is the same handful of keys whatever created it — the shape a reader
 * can rely on, and the same rule the directory record follows.
 */
export function sessionOriginRecord(entry: SessionOriginEntry): SessionOriginRecord {
  if (entry.kind === "automation")
    return { kind: "automation", automationId: entry.automationId, at: entry.at };

  if (entry.kind === "github")
    return { kind: "github", review: entry.review === true, at: entry.at };

  return {
    kind: "web",
    ...(entry.orchestrator === true && { orchestrator: true }),
    at: entry.at,
  };
}
