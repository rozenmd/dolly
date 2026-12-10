/**
 * One record per session that has a public id: where it lives, what kind it is and when it was
 * created. As `owner` becomes a control plane for one Durable Object per session, the facts about a
 * session are scattered over its keys (`session:`, `session-alias:`, `home:`, `child-parent:`,
 * `child-branch:`, `remote-facts:`, `chief:session`, `session-meta:`); this is the one record that
 * says where a session runs: `session-dir:<public id>` → `{ home, kind, parent?, createdAt }`.
 *
 * This change only writes it. Nothing routes, authorises, lists or decides anything from it: the
 * routing gate and `homeOf` (session-home.ts, agent.ts), the facts push (`sessionFacts`), `status`
 * and delivery read exactly the keys they read before, so deleting or corrupting a record changes
 * no behaviour, and an older build (which has no idea the key exists) ignores it. A later change
 * reads it.
 *
 * A record is written once, in the same storage put that makes the session exist, so there is no
 * pending state and no record can describe a session that was never created:
 *
 * - a session hosted in `owner` (`startSession` for the web app, the chief of staff and an
 *   orchestrator; `devSeed`): the record is one more key in the put that already writes
 *   `session:<public id>` and its `session-alias:`, so it adds no storage operation;
 * - a session created in its own object (`createRemoteChild`, behind `settings:session-objects`):
 *   the record is one more key in the put that already writes `home:`, `child-parent:` and
 *   `child-branch:`, so it adds none there either.
 *
 * The kinds are the ones the code can honestly tell apart today:
 *
 * - `kind: "web"` is a session `owner` started. An orchestrator and the chief of staff are that
 *   same kind with a flag (`orchestrator`, `chief`), never a home of their own: all three live in
 *   `owner`, and the flag says what the session is for, not where it runs. `devSeed` writes it too:
 *   the seeded session is an ordinary web-app session, in a local checkout;
 * - `kind: "worker"` is a session `owner` spawned into its own object, and it names the parent it
 *   was spawned from. Its `home` is the object's name, derived from the id in the one place that
 *   defines that name (session-id.ts), so the record and the `home:` key written beside it cannot
 *   disagree.
 *
 * The one flag written later than the create is the chief of staff's: `startSession` writes an
 * ordinary `web` record for every session `owner` starts, and `ensureChief` adds `chief: true` in
 * the put that appoints the session under `chief:session` — the create's instant preserved, one
 * more key in a put (and a read) that already happens. So a session is flagged `chief` exactly
 * while `chief:session` names it, and a create that fails after naming the session leaves an
 * ordinary web-app record, never a chief that is not the chief.
 *
 * What a record means when a create did not finish, since it is written before the create's later
 * steps run:
 *
 * - a web-app record is written with `session:<public id>`, which is the session's existence on
 *   `owner`'s side, so a create that fails afterwards (a settings or workspace write) leaves that
 *   session and its ordinary record — the same session a retried create is asked for;
 * - a worker's record is a reservation in exactly the sense `home:` and `child-parent:` are: it
 *   names the object and the parent `owner` created the session for, before that object adopts the
 *   conversation. If adoption never succeeds the record stays (as `home:` does) and the spawn's
 *   retry converges on the same id and the same `createdAt`. The presence of a record therefore does
 *   not establish that the object has hosted a conversation: it is `owner`'s record of the create,
 *   and anything that needs the conversation asks the object, as `status` does today.
 *
 * Kinds with no public id get no record, because this mints none: a locally spawned child
 * (`Coordination.spawn` with the setting off) is a conversation in `owner` with a decimal id, and an
 * automation run, an automatic review and a GitHub thread are not sessions with a public id yet.
 * Sessions created before this exists have no record either: there is no backfill, no sweep and no
 * read-path repair here (those are later, batched steps), so a reader must treat "no record" as
 * "not written yet", never as "no such session".
 *
 * The record carries no conversation id, title, model or secret: `home`, `kind`, the parent's id
 * and the creation instant are everything a control plane needs to say where a session lives, what
 * it is and where it came from.
 */

import { sessionObjectName, type PublicSessionId } from "./session-id";

/** `owner`'s prefix for a session's directory record. */
export const SESSION_DIR_PREFIX = "session-dir:";

/**
 * The key a session's directory record is stored under (`session-dir:<public id>`). Written where
 * the session is created, beside the key that names it; nothing reads it yet.
 */
export function sessionDirKey(publicId: PublicSessionId): string {
  return `${SESSION_DIR_PREFIX}${publicId}`;
}

/**
 * The name of the object a session created in its own object lives in: `session-<public id>`. The
 * same string `home:<public id>` holds for it (session-id.ts's `sessionObjectName`).
 */
export type SessionObjectHome = `session-${PublicSessionId}`;

/**
 * A session's directory record, as stored.
 *
 * `home` and `kind` are a closed pair: a session `owner` started lives in `owner` and is `web`; one
 * created in its own object lives in that object and is a `worker`. Nothing writes any other
 * combination, and a worker always names its parent, while a web-app session never has one (its
 * parent, if the sidebar shows it under one, is a children-registry fact, not where it was created).
 */
export type SessionDirRecord =
  | {
      /** `owner` hosts it: every web-app session, the chief of staff and the dev seed. */
      home: "owner";
      kind: "web";
      /** Epoch ms, from `owner`'s clock, when the session was created. */
      createdAt: number;
      /** Started as an orchestrator (orchestrator.ts): listed under the chief of staff. */
      orchestrator?: true;
      /**
       * The chief of staff (chief.ts): one standing web-app session per Dolly instance, added by the
       * put that appoints it (`chief:session`), never by the create.
       */
      chief?: true;
    }
  | {
      /** Its own object, named after the public id it was minted with. */
      home: SessionObjectHome;
      kind: "worker";
      /**
       * The parent's id, exactly as `owner` recorded it on the spawn (`child-parent:`): the public
       * id of a parent that lives in its own object, and otherwise its decimal conversation id in
       * `owner`, where a web-app session and a locally spawned child are addressed that way. The
       * `session-alias:` key that names a web-app session's public id is not read here: a lookup on
       * the spawn path would be the new work this record must not add.
       */
      parent: string;
      /** Epoch ms, from `owner`'s clock, when the spawn created the session. */
      createdAt: number;
    };

/** What a write site knows when it writes a record: the rest is derived here, once. */
export type SessionDirEntry =
  | {
      kind: "web";
      publicId: PublicSessionId;
      createdAt: number;
      /** `input.orchestrator` on a web-app start. */
      orchestrator?: boolean;
      /** This is the chief of staff `ensureChief` is appointing (chief.ts). */
      chief?: boolean;
    }
  | {
      kind: "worker";
      publicId: PublicSessionId;
      /** The parent's id as `owner` recorded it on the spawn (see `SessionDirRecord`). */
      parent: string;
      createdAt: number;
    };

/**
 * The record for one session, encoded for storage: `home` follows from the kind and the public id
 * (`owner` for a web-app session, the session object's name for a worker), and a flag is written
 * only when it is set, so the stored value is the same handful of keys whatever created it.
 */
export function sessionDirRecord(entry: SessionDirEntry): SessionDirRecord {
  if (entry.kind === "worker") {
    return {
      home: objectHome(entry.publicId),
      kind: "worker",
      parent: entry.parent,
      createdAt: entry.createdAt,
    };
  }

  return {
    home: "owner",
    kind: "web",
    createdAt: entry.createdAt,
    ...(entry.orchestrator === true && { orchestrator: true }),
    ...(entry.chief === true && { chief: true }),
  };
}

/** The object name for a public id, narrowed to the shape `home:` records for it. */
function objectHome(publicId: PublicSessionId): SessionObjectHome {
  // SAFETY: `sessionObjectName` is the one definition of an object's name, `session-<public id>`,
  // which is exactly this type.
  return sessionObjectName(publicId) as SessionObjectHome;
}
