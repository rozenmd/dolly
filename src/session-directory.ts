/**
 * One record per session that has a public id: where it lives, what kind of session it is and when
 * it was created. As `owner` becomes a control plane for one Durable Object per session, the facts
 * about a session are scattered over its keys (`session:`, `session-alias:`, `home:`,
 * `child-parent:`, `child-branch:`, `remote-facts:`, `chief:session`, `session-meta:`); this is the
 * one record that says where a session runs: `session-dir:<public id>` →
 * `{ home, kind, parent?, createdAt }`.
 *
 * **A record never precedes the session it describes.** Each write sits in a put that already
 * happens, at the moment the session itself comes into being, and nothing reads a record back — not
 * even the path that writes it. So a record existing means the session exists, and one change
 * writes it exactly once:
 *
 * - a session `owner` hosts (`startSession` for the web app and an orchestrator; `devSeed`): the
 *   record rides the put that writes `session:<public id>` and its `session-alias:`. That put is
 *   where the session begins: the conversation exists, and from it `owner` can answer a request.
 *   One more key in that batch, no storage operation added;
 * - a session in its own object (`createSessionObject`, behind `settings:session-objects`): nothing
 *   is written when `owner` claims the spawn. The record rides the put that stores the session's
 *   **first facts push** (`Agent.sessionFacts` → `RemoteFacts.save`), so it exists only once the
 *   object exists and has spoken for itself. One more key in that put, no storage operation added,
 *   and later pushes write nothing for it. Its `createdAt` is when the object first reported, not
 *   when the spawn was claimed, its `kind` is the one that push states, and its `parent` is the
 *   `child-parent:` value that push already reads, written only when that value is a public id.
 *   The exception is a session `owner` created there itself, with no parent (`session-origin:`,
 *   session-origin.ts): its `kind` and `orchestrator` come from that record of `owner`'s own, never
 *   from the push, its `createdAt` is when `owner` created it, and it names no parent.
 *
 * `kind` is the creation path that made the session, not a role it can take on later: an
 * orchestrator and the chief of staff are `web` sessions like any other — `owner` hosts the chief,
 * and an orchestrator is hosted by `owner` too unless its own switch sent it to an object of its
 * own — and the `chief:session` key is what names the chief. The kinds this change can tell apart
 * are:
 *
 * - `kind: "web"` is a session `owner` started — the web app, an orchestrator (`orchestrator: true`
 *   says it was started as one) and the dev seed, which is an ordinary web-app session in a local
 *   checkout. `owner` hosts those; a web session it starts in an object of its own (no parent, the
 *   path session-origin.ts records) is the same kind with a different `home`;
 * - `kind: "worker"` is a session in its own object that has reported to `owner`. Its `home` is the
 *   object's name, derived from the id in the one place that defines that name (session-id.ts), so
 *   the record and the `home:` key `owner` recorded beside it cannot disagree.
 * - `kind: "automation"` is a run of an automation in an object of its own. It is vocabulary in this
 *   change and nothing writes it: an automation run is still a conversation in `owner`, so this
 *   build only knows the word — a push that states it, or an origin record of that kind, is what a
 *   later creation path's record will be built from.
 * - `kind: "github"` is a session a GitHub delivery started in an object of its own: one pull
 *   request's comment thread, or one reviewed head. Like `automation` (and unlike `worker`), it has
 *   no parent: `owner`'s `session-origin:` record is what its first push is accepted on, and what
 *   the record's `createdAt` comes from.
 *
 * A new creation path adds a kind; it never changes the meaning of one that exists, so a reader can
 * branch on `kind` without learning about the paths added after it.
 *
 * A kind whose session lives in its own object travels with the session: the creation path that
 * makes it decides it (agent.ts's `SessionCreation`), the object records it with its adoption and
 * states it in every facts push (`SessionFacts.kind`), and the record written from the first push is
 * built from that (`firstFactsDirectory` in agent.ts). `owner` never guesses it, and it costs the
 * push nothing: it is one field of the value that push already stores. A push that states no kind —
 * an object built before the field existed — is a worker, which is the only such kind there has ever
 * been, and so is a kind this build does not know. Because Durable Object RPC carries no caller
 * identity, `owner` trusts whatever kind a push states: what that can do today is write a kind into
 * a record nothing reads, so a wrong one is inert.
 *
 * The one session in its own object whose kind does not travel is the one `owner` created itself,
 * with no parent: there is no object state to carry it, because the kind is `owner`'s decision, so
 * `owner` records it in its own `session-origin:` value and builds the record's `kind` and
 * `orchestrator` from that instead of from the push (a push is unauthenticated and cannot choose
 * them). That record is also what makes the push acceptable at all: there is no `child-parent:` for
 * such a session.
 *
 * Kinds with no public id get no record, because this mints none: a locally spawned child
 * (`Coordination.spawn` with the setting off) is a conversation in `owner` with a decimal id, and an
 * automation run is not a session with a public id yet. An automatic review and a GitHub `/dolly`
 * comment thread are conversations in `owner` today, with a decimal id and no record; a GitHub
 * session started behind the setting's `github` switch is one `owner` mints a public id for, and
 * this record says `github` for it (a later stage of this branch).
 * Sessions created before this exists have no record either: there is no backfill, no sweep and no
 * read-path repair here (those are later, batched steps), so a reader must treat "no record" as
 * "not written yet", never as "no such session".
 *
 * The record carries no conversation id, title, model or secret: a session is named by its public
 * id everywhere in it, and a parent that has no public id (a session `owner` addresses by its
 * decimal conversation id) is left out rather than written as an id nothing outside `owner` can
 * resolve — `child-parent:` keeps the truth for every spawn.
 */

import { sessionObjectName, type PublicSessionId } from "./session-id";

/** `owner`'s prefix for a session's directory record. */
export const SESSION_DIR_PREFIX = "session-dir:";

/**
 * The key a session's directory record is stored under (`session-dir:<public id>`). Written in the
 * put that first makes the session exist — the create that names it for a session in `owner`, the
 * first facts push for one in its own object — and nothing reads it yet.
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
 * `home` and `kind` are a pair, not an independent choice: a session `owner` hosts is `web`; one in
 * an object of its own is the kind its own object stated in its first facts push (a worker, and a
 * kind this build does not know is narrowed to one where the push is read — `Agent.sessionFacts`) —
 * or `web`, for the session `owner` created there itself with no parent, whose kind comes from
 * `owner`'s own `session-origin:` record (session-origin.ts). Nothing writes any other combination.
 */
export type SessionDirRecord =
  | {
      /** `owner` hosts it: every web-app session, an orchestrator and the dev seed. */
      home: "owner";
      kind: "web";
      /** Epoch ms, from `owner`'s clock, when the session was created. */
      createdAt: number;
      /** Started as an orchestrator (orchestrator.ts): listed under the chief of staff. */
      orchestrator?: true;
    }
  | {
      /**
       * Its own object, named after the public id it was minted with: a session `owner` created
       * there itself, with no parent (`session-origin:`).
       */
      home: SessionObjectHome;
      kind: "web";
      /** Epoch ms, from `owner`'s origin record, when `owner` created the session. */
      createdAt: number;
      /** Started as an orchestrator, as that record says. */
      orchestrator?: true;
    }
  | {
      /** Its own object, named after the public id it was minted with. */
      home: SessionObjectHome;
      kind: "worker";
      /**
       * The parent's public id, when `owner` recorded one: a parent that lives in its own object is
       * addressed by its public id. Absent when the parent has no public id — `owner` addresses a
       * session it hosts by its decimal conversation id, which is private to `owner` — so a reader
       * never sees an id it cannot resolve, and `child-parent:` keeps that truth for the spawn.
       */
      parent?: PublicSessionId;
      /**
       * Epoch ms, from `owner`'s clock, when the object first reported this session to `owner` —
       * not when the spawn was claimed (session-facts.ts writes them together).
       */
      createdAt: number;
    }
  | {
      /**
       * Its own object, named after the public id it was minted with: a run of an automation, which
       * has no parent either. Nothing writes this record yet (see the kind's note above).
       */
      home: SessionObjectHome;
      kind: "automation";
      /** Epoch ms, from `owner`'s origin record, when `owner` created the run's session. */
      createdAt: number;
    }
  | {
      /**
       * Its own object, named after the public id it was minted with: a session a GitHub delivery
       * started (a comment thread, or one reviewed head), which has no parent either. Whether it is
       * a review's session is the origin record's `review` (session-origin.ts); this record says
       * only where it lives and what it is.
       */
      home: SessionObjectHome;
      kind: "github";
      /** Epoch ms, from `owner`'s origin record, when `owner` created the session. */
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
      /**
       * `owner` created it in an object of its own, with no parent (`session-origin:`), instead of
       * hosting it. Its home is the object named after its public id, as for every other kind that
       * lives in one; absent means `owner` hosts it.
       */
      inObject?: true;
    }
  | {
      /** The kind the session stated for itself (narrowed at the push, `Agent.sessionFacts`). */
      kind: "worker";
      publicId: PublicSessionId;
      /** The parent's public id, when `owner` recorded one (see `SessionDirRecord`). */
      parent?: PublicSessionId;
      createdAt: number;
    }
  | {
      /**
       * A run of an automation, from `owner`'s own `session-origin:` record (session-origin.ts): the
       * kind of session `owner` creates with no parent, like a web one, and never a spawned child.
       */
      kind: "automation";
      publicId: PublicSessionId;
      createdAt: number;
    }
  | {
      /**
       * A session a GitHub delivery started, from `owner`'s own `session-origin:` record: a session
       * `owner` creates with no parent, exactly like a web one, and never a spawned child.
       */
      kind: "github";
      publicId: PublicSessionId;
      createdAt: number;
    };

/**
 * The record for one session, encoded for storage: `home` follows from the kind and the public id
 * (`owner` for a web-app session, the session object's name for any kind that lives in one), and an
 * optional field is written only when it is known, so the stored value is the same handful of keys
 * whatever created it.
 */
export function sessionDirRecord(entry: SessionDirEntry): SessionDirRecord {
  if (entry.kind !== "web") {
    return {
      home: objectHome(entry.publicId),
      kind: entry.kind,
      ...(entry.kind === "worker" && entry.parent !== undefined && { parent: entry.parent }),
      createdAt: entry.createdAt,
    };
  }

  // A web session `owner` created in an object of its own: the one kind of web session that does
  // not live in `owner`.
  if (entry.inObject === true) {
    return {
      home: objectHome(entry.publicId),
      kind: "web",
      createdAt: entry.createdAt,
      ...(entry.orchestrator === true && { orchestrator: true }),
    };
  }

  return {
    home: "owner",
    kind: "web",
    createdAt: entry.createdAt,
    ...(entry.orchestrator === true && { orchestrator: true }),
  };
}

/** The object name for a public id, narrowed to the shape `home:` records for it. */
function objectHome(publicId: PublicSessionId): SessionObjectHome {
  // SAFETY: `sessionObjectName` is the one definition of an object's name, `session-<public id>`,
  // which is exactly this type.
  return sessionObjectName(publicId) as SessionObjectHome;
}
