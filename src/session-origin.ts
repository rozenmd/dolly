/**
 * `owner`'s own record that it created a session in an object of its own, with no parent:
 * `session-origin:<public id>` → `{ kind, orchestrator?, at }` for a web-app session,
 * `{ kind: "automation", automationId, at }` for a run of an automation, or
 * `{ kind: "github", review, at }` for a session a GitHub delivery started.
 *
 * Every other session in its own object was spawned for a parent, so `child-parent:<public id>` is
 * the record that says where it came from (and is the only authorization `owner` had for its
 * facts push). A session `owner` starts itself — the web app, a GitHub delivery, an automation run
 * — has no parent at all, so that key says nothing about it, and this is the record that does: what
 * kind of session it is, whether it was started as an orchestrator (web) or as a reviewed head
 * (github), and when `owner` created it.
 *
 * It is written once, by the creation path, in the same put that records the session's home
 * (`home:<public id>`) — the put that brings the session into being. A record never precedes the
 * session it describes, and nothing rewrites it: a creation that dies before that put leaves no
 * session and no record, and a retried create finds its claim and writes nothing twice.
 *
 * It is written by the one creation path that makes such a session: `owner.createWebSession` →
 * `createSessionObjectNow` (agent.ts), in the same put as the home. `POST /api/sessions` reaches
 * that path through `startSession` when `owner`'s own switch for the start's kind is on — `web` for
 * a plain start, `orchestrator` for one started as an orchestrator — and a start whose kind's
 * switch is off is hosted in `owner` and writes no such record.
 *
 * The `github` shape is written by `Agent.createGitHubSession` (agent.ts), the creation a thread's
 * first delivery takes behind the setting's `github` switch: its own marker transaction writes the
 * marker, the home, this record and the routing gate's flag in one `ctx.storage.transaction`, and
 * nothing else writes it. `admitGitHub` calls that creation for a thread that has no session yet,
 * when the switch is on; a thread that already has one takes today's path and writes nothing.
 *
 * The `automation` shape is vocabulary in this change, and no path writes it yet: an automation run
 * is still a conversation in `owner`. The readers split in two, and only the first group refuses a
 * record of a kind it does not accept:
 *
 * - **Permission readers**, which decide what a session may do or reach with another, accept the
 *   `web` and `github` shapes (`originFromRecord` maps each to the origin a session `owner` hosts
 *   with that thread has, and the record decoders in agent.ts accept both) and so refuse an
 *   `automation` record exactly as they refuse a value this build cannot read: `hostedFrom` (and,
 *   through the origin it reports, `workerScope`, `originMayReadSessions`,
 *   `statusFrom`'s widest leg — `webRooted`, asked before a target outside the caller's own family is
 *   read — and the local `sessionOrigin`/`mayReadSessions` rule they mirror), `homedTarget`,
 *   `deliverFrom` and `ownerAutomations`. A github record narrows exactly as a github thread in
 *   `owner` does today: a review (`review: true`) may read other sessions, a comment thread may
 *   not, neither is web-rooted for the widest reach, and the automations tool refuses both.
 *   `sessionOrigin` itself never reads this record: it answers for a conversation in `owner`, and a
 *   session in an object of its own has none there.
 *   `statusInHomedObject` — the read `statusFrom` and `task_status` share — never reads it either: a
 *   target is placed by its `home:` and the two family edges, so the target's own kind decides
 *   nothing there.
 * - **Presence readers**, which only need to know that `owner` created this session itself, take any
 *   record it finds, whatever the kind: `sessionFacts` (the push is accepted, and its row is marked
 *   as its own workspace), `publishRemote` (the creator's evidence for publishing it), `rowOrigin`
 *   (`RowOrigin.ownWorkspace`), `remoteOwnWorkspace` (a workspace still on its way) and
 *   `createChildForSessionObject` (a parentless session is at the top of a tree: depth 0). A record
 *   of the `automation` kind is accepted by all five today, exactly as an unknown value is, so the
 *   change that first writes one must decide each of them — whether the run's row states its own
 *   workspace, whether it may spawn, and at what depth — before it ships. Nothing is reachable
 *   meanwhile: nothing writes such a record. The `github` kind is accepted by the same five, which
 *   is what makes a GitHub session's first push, publication and row work exactly as a web one's;
 *   whether it may spawn, and at what depth, is decided by the same records.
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
 * (session-directory.ts): `web` is a session the owner started, `github` is one a GitHub delivery
 * started (a comment thread or a reviewed head, `review` says which). A kind is added here with its
 * creation path, never inferred.
 *
 * `orchestrator` is present only for a session started as one (orchestrator.ts), and `at` is when
 * `owner` created it, from its own clock — the instant the directory record written from the
 * session's first push carries.
 *
 * `automation` is the second shape: a run of an automation, in an object of its own, recorded with
 * the automation's own id — the id its document in `AutomationDoc` has, never a conversation. It is
 * vocabulary in this change and nothing more: no path writes one yet (an automation run is still a
 * conversation in `owner`), and every reader of this record still treats it exactly as it treats a
 * value it does not know, so a record of this kind is refused where a `web` one is accepted. The
 * creation that writes it, behind the `automation` switch, is a later change.
 *
 * `github` is the third: a session a GitHub delivery started. `review` is the same flag a session
 * `owner` hosts with that thread has today (`SessionOrigin.github`, agent.ts's `sessionOrigin`),
 * so the permission readers answer it exactly as they answer that session: a review may read other
 * sessions' history, a comment thread may not, and neither is web-rooted. The record is written by
 * the admission path's own marker transaction, only for a thread that has no session yet and only
 * with the setting's `github` switch on.
 */
export type SessionOriginRecord =
  | {
      /** What kind of session `owner` created: a web-app session (`kind: "web"`). */
      kind: "web";
      /** Started as an orchestrator: listed under the chief of staff (orchestrator.ts). */
      orchestrator?: true;
      /** Epoch ms, from `owner`'s clock, when the session was created. */
      at: number;
    }
  | {
      /** A run of an automation, in an object of its own: vocabulary, written by nothing yet. */
      kind: "automation";
      /** The automation's id, as its run's document stores it (`AutomationProvenance.automationId`). */
      automationId: string;
      /** Epoch ms, from `owner`'s clock, when the run's session was created. */
      at: number;
    }
  | {
      /**
       * A session a GitHub delivery started, in an object of its own: one per reviewed head
       * (`review: true`) and one per pull request's `/dolly` comment thread (`review: false`).
       */
      kind: "github";
      /**
       * The thread is one reviewed head's: `true` for an automatic pull request review, `false` for
       * a comment thread. What the session came from, in the same words `SessionOrigin` uses for a
       * session `owner` hosts (`kind: "github"`, `review`), because the permission readers compare
       * against that shape: a review may read other sessions' history, a comment thread may not.
       */
      review: boolean;
      /** Epoch ms, from `owner`'s clock, when the session was created. */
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
      /** A GitHub delivery's session: a reviewed head, or a pull request's comment thread. */
      kind: "github";
      /** The session is one reviewed head's (`true`) or one comment thread's (`false`). */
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
