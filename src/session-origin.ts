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
 * The `automation` shape is vocabulary in this change, and no path writes it yet: an automation run
 * is still a conversation in `owner`. Every reader below decides what it may act on by decoding the
 * `web` shape strictly (`StoredSessionOrigin` in agent.ts), so a record of the `automation` kind is
 * refused exactly as a value this build does not know is — one shape is added at a time, and the
 * creation that writes it follows with the reads that must accept it.
 *
 * It is read by four `owner` checks, and by nothing else:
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
 * the automation's own id — the id its document in `AutomationDoc` has, never a conversation. It is
 * vocabulary in this change and nothing more: no path writes one yet (an automation run is still a
 * conversation in `owner`), and every reader of this record still treats it exactly as it treats a
 * value it does not know, so a record of this kind is refused where a `web` one is accepted. The
 * creation that writes it, behind the `automation` switch, is a later change.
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
      /** A run of an automation, in an object of its own: vocabulary, written by nothing yet. */
      kind: "automation";
      /** The automation's id, as its run's document stores it (`AutomationProvenance.automationId`). */
      automationId: string;
      /** Epoch ms, from `owner`'s clock, when the run's session was created. */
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
    };

/**
 * The value for one creation, encoded for storage: an optional field is written only when it is
 * known, so the stored record is the same handful of keys whatever created it — the shape a reader
 * can rely on, and the same rule the directory record follows.
 */
export function sessionOriginRecord(entry: SessionOriginEntry): SessionOriginRecord {
  return entry.kind === "automation"
    ? { kind: "automation", automationId: entry.automationId, at: entry.at }
    : {
        kind: "web",
        ...(entry.orchestrator === true && { orchestrator: true }),
        at: entry.at,
      };
}
