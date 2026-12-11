import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";

/**
 * Dolly's issue tracker, stored in objects of its own.
 *
 * `owner` (the `Agent` class) is the control plane for sessions and it is already the busiest
 * object in the system, so nothing about projects, issues or epics lives there. The tracker is one
 * directory object named `projects` plus one object per project named `project-<CODE>`:
 *
 * - `projects` is the directory: which projects exist, who joined one, and the requests that
 *   already have an answer.
 * - `project-<CODE>` holds that project's issues, epics, comments, linked pull requests, its
 *   number sequence and its own request log. A code is 3 to 6 letters A-Z and is also the object's
 *   name, so the name is the identity: a code passed to a call never decides which project answers.
 *
 * Each object's name decides its role once, in the constructor. Any other name, and any method the
 * object's role does not serve, is refused before storage is touched.
 *
 * This class is INERT in this deploy: no HTTP route, agent tool or web view calls it, and nothing
 * in `owner` reads or writes it. The first caller arrives in a later change, behind a setting.
 *
 * Adding a Durable Object class cannot be rolled back on Cloudflare: an object's storage outlives
 * the Worker version that created it. So the class name (`Projects`), the binding (`PROJECTS`) and
 * the meaning of every table and column below are fixed for good; a later `schema_version` may only
 * ADD tables and columns, never rename or repurpose one. Every answer is plain JSON-safe data and
 * later fields are added as optional ones, so objects and Workers running different versions during
 * a deploy still understand each other.
 */

const DIRECTORY = "projects";

/** A project object's name is this prefix and its uppercase code. */
const PROJECT_PREFIX = "project-";

/** A project object's name: its uppercase code is the object's identity. */
const PROJECT_NAME = /^project-([A-Z]{3,6})$/;

/** A code as a caller may spell it; it is upper-cased before it is stored or compared. */
const CODE_INPUT = /^[A-Za-z]{3,6}$/;

/** A code as it is stored and as it names an object. */
const CODE = /^[A-Z]{3,6}$/;

/** Codes the tracker will not hand out: they read as commands, not as names. */
const RESERVED: ReadonlySet<string> = new Set(["ALL", "NEW", "API"]);

/** The schema this code creates. Later versions may only add tables and columns. */
const SCHEMA_VERSION = 1;

const VERSION_KEY = "schema_version";

/** The `request.kind` a directory request row was written for (idempotency; see createProject). */
const CREATE_PROJECT = "create-project";

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 4_000;
const SESSION_MAX = 128;

const NAME_RULE =
  "Expected the object name `projects` (the directory) or `project-<CODE>` with a code of 3 to 6 letters A-Z";

const CREATE_PROJECT_RULE =
  "Expected { code: 3 to 6 letters A-Z, title: 1 to 200 characters, description?: string, ownerSession?: string, requestId: UUID }, with well-formed text";

const Instant = Schema.Finite.check(Schema.isGreaterThan(0));

/**
 * A lone UTF-16 surrogate. JavaScript strings can hold one, but SQLite binds text as UTF-8 and
 * stores the replacement character instead, so a title holding one would come back changed from
 * storage: the answer a create returned and every later read of that project would disagree.
 * Text the tracker stores is therefore well-formed, and refused rather than silently rewritten.
 */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** Text SQLite keeps exactly as it was bound, so an answer equals what a later read returns. */
const WellFormed = Schema.makeFilter((value: string) => !LONE_SURROGATE.test(value), {
  message: "Expected well-formed text",
});

/** Every entry point passes a clock; nothing here trusts an argument that is not a real instant. */
function instant(now: number) {
  const decoded = Schema.decodeUnknownOption(Instant)(now);

  if (Option.isNone(decoded)) throw new Error("Expected the current time");

  return decoded.value;
}

const Title = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(TITLE_MAX), WellFormed);

const Description = Schema.String.check(Schema.isMaxLength(DESCRIPTION_MAX), WellFormed);

const SessionName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SESSION_MAX),
  WellFormed,
);

const Code = Schema.String.check(Schema.isPattern(CODE_INPUT));

const CreateProject = Schema.Struct({
  code: Code,
  title: Title,
  description: Schema.optional(Description),
  ownerSession: Schema.optional(SessionName),
  requestId: Schema.String.check(Schema.isUUID()),
});

const Describe = Schema.Struct({ code: Schema.optional(Code) });

/**
 * One project as it is answered and stored. A stored answer is read back permissively — plain text
 * and numbers, with none of the write path's caps or patterns — because a later version may widen a
 * bound this code has today, and a legitimate retry must replay rather than fail as "an invalid
 * answer" against a rule the writer was allowed to break.
 */
const StoredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  ownerSession: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  archivedAt: Schema.NullOr(Schema.Finite),
});

const StoredAnswer = Schema.Struct({ project: StoredProject });

export type ProjectRecord = typeof StoredProject.Type;

export type ProjectCounts = {
  needsYou: number;
  inReview: number;
  done: number;
  epics: number;
};

export type DescribeAnswer = {
  readonly code: string;
  readonly schemaVersion: number;
  readonly counts: ProjectCounts;
};

type Role = { readonly kind: "directory" } | { readonly kind: "project"; readonly code: string };

/** The role an object's name gives it, or undefined for a name the tracker does not use. */
function roleOf(name: string | undefined): Role | undefined {
  if (name === DIRECTORY) return { kind: "directory" };

  const match = name === undefined ? null : PROJECT_NAME.exec(name);

  return match ? { kind: "project", code: match[1] } : undefined;
}

/**
 * The object name a project code names — the only spelling a caller should use. The code is
 * upper-cased and checked here, so a caller cannot mint `project-acme` (which no object answers)
 * or `project-<something else>` by accident. A reserved code is still a valid name: the directory,
 * not the name, decides which codes may be handed out.
 */
export function projectObjectName(code: string): string {
  const upper = code.toUpperCase();

  if (!CODE.test(upper))
    throw new Error(`Expected a project code of 3 to 6 letters A-Z, not \`${code}\``);

  return `${PROJECT_PREFIX}${upper}`;
}

/** Which fields of a create call fail their own schema: names only, never a value. */
function failedFields(value: Partial<typeof CreateProject.Encoded>) {
  // A caller can send anything over RPC, including nothing at all: the fields are then all that is
  // left to name, and reading them off a non-object must not be the error the caller sees.
  const { code, title, description, ownerSession, requestId } = CreateProject.fields;
  const sent = value ?? {};

  const failed = [
    Option.isNone(Schema.decodeUnknownOption(code)(sent.code)) ? "code" : "",
    Option.isNone(Schema.decodeUnknownOption(title)(sent.title)) ? "title" : "",
    Option.isNone(Schema.decodeUnknownOption(description)(sent.description)) ? "description" : "",
    Option.isNone(Schema.decodeUnknownOption(ownerSession)(sent.ownerSession))
      ? "ownerSession"
      : "",
    Option.isNone(Schema.decodeUnknownOption(requestId)(sent.requestId)) ? "requestId" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

/** A row of the directory's `project` table, as SQLite returns it. */
type ProjectRow = {
  code: string;
  title: string;
  description: string | null;
  owner_session: string | null;
  created_at: number;
  archived_at: number | null;
};

function projectRecord(row: ProjectRow): ProjectRecord {
  return {
    code: row.code,
    title: row.title,
    description: row.description,
    ownerSession: row.owner_session,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
  };
}

export class Projects extends DurableObject<Env> {
  /** Decided once, here: an object can never change which role its name gave it. */
  private readonly role: Role | undefined;

  /** Whether this object's tables exist in this instance already. */
  private initialized = false;

  /** The schema version the database holds; 1 until a later version adds to it. */
  private version = SCHEMA_VERSION;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.role = roleOf(ctx.id.name);
  }

  /**
   * The directory's tables. `project` holds one row per project, `member` who joined one through
   * what, and `request` the answer each request id already got (see createProject).
   */
  private createDirectoryTables(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS project (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      title TEXT NOT NULL,
      description TEXT,
      owner_session TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS member (
      public_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      via TEXT,
      at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
  }

  /**
   * One project's tables. Issues and epics share ONE number sequence per project (the `item` row of
   * `seq`; the next change allocates from it), so `ACME-12` names exactly one of them and a comment
   * or a linked pull request is never ambiguous about which kind it belongs to.
   *
   * `issue.status` is exactly one of the three states the tracker has, enforced by the table: a
   * fourth value is a schema change, not a value. `issue_pull` is a list of links with the last
   * state read for each, and `request` is this object's own idempotency log.
   */
  private createProjectTables(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);

    sql.exec(`CREATE TABLE IF NOT EXISTS epic (
      number INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS issue (
      number INTEGER PRIMARY KEY,
      epic_number INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK(status IN ('needs you','in review','done')),
      status_by TEXT,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS comment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_kind TEXT NOT NULL CHECK(item_kind IN ('issue','epic')),
      item_number INTEGER NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE INDEX IF NOT EXISTS comment_item ON comment (item_kind, item_number, id)`);

    sql.exec(`CREATE TABLE IF NOT EXISTS issue_pull (
      issue_number INTEGER NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT,
      state TEXT,
      title TEXT,
      checked_at INTEGER,
      PRIMARY KEY(issue_number, repository, number)
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
  }

  /**
   * Create this object's tables and record the schema version, once. It is lazy (the first call
   * does it), idempotent (every statement is `IF NOT EXISTS`, the version row is `INSERT OR
   * IGNORE`) and one transaction, so a database is never left half-created.
   */
  private init(role: Role) {
    if (this.initialized) return;

    const sql = this.ctx.storage.sql;

    this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);

      if (role.kind === "directory") this.createDirectoryTables(sql);
      else this.createProjectTables(sql);

      sql.exec(
        `INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`,
        VERSION_KEY,
        String(SCHEMA_VERSION),
      );
    });

    const stored = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", VERSION_KEY)
      .toArray()[0]?.value;

    // A newer version is fine: later versions only add tables and columns, and this code reads only
    // the ones it knows. A value that is not a version at all is not.
    if (stored === undefined || !/^[1-9][0-9]*$/.test(stored))
      throw new Error(`Invalid ${VERSION_KEY} in \`${this.ctx.id.name}\``);

    this.version = Number(stored);
    this.initialized = true;
  }

  /** This object's role, or the refusal every method makes for a name the tracker does not use. */
  private roleFor(method: string): Role {
    if (this.role === undefined)
      throw new Error(
        `${NAME_RULE}; \`${method}\` was called on \`${this.ctx.id.name ?? "(unnamed)"}\``,
      );

    return this.role;
  }

  /** This object as the directory, its tables in place, or the refusal that it is not one. */
  private directory(method: string) {
    const role = this.roleFor(method);

    if (role.kind !== "directory")
      throw new Error(
        `\`${method}\` is a directory method: \`${this.ctx.id.name}\` is a project object`,
      );

    this.init(role);

    return { sql: this.ctx.storage.sql };
  }

  /** This object as one project, its tables in place, or the refusal that it is not one. */
  private project(method: string) {
    const role = this.roleFor(method);

    if (role.kind !== "project")
      throw new Error(
        `\`${method}\` is a project method: \`${this.ctx.id.name}\` is the directory object`,
      );

    this.init(role);

    return { code: role.code, sql: this.ctx.storage.sql, version: this.version };
  }

  /**
   * Every project, by code. The directory's only read: it returns what a list shows and nothing
   * that lives in a project's object.
   */
  async listProjects(): Promise<{ projects: ProjectRecord[] }> {
    const { sql } = this.directory("listProjects");

    const projects = sql
      .exec<ProjectRow>(
        `SELECT code, title, description, owner_session, created_at, archived_at
         FROM project ORDER BY code`,
      )
      .toArray()
      .map(projectRecord);

    return { projects };
  }

  /**
   * Claim a code for a new project. The claim and the answer's record are one transaction: the row
   * exists in `project` and the answer exists in `request` before this returns, so a retried call
   * with the same `requestId` gets that exact answer back, and a call whose code is taken leaves
   * neither. Codes are stored upper-case and unique case-insensitively.
   */
  async createProject(
    now: number,
    value: typeof CreateProject.Type,
  ): Promise<typeof StoredAnswer.Type> {
    // The role, and so the object's name, is settled before any input is read: a wrong-role or
    // unnamed object refuses as that, never as a bad clock or a bad body.
    const { sql } = this.directory("createProject");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateProject)(value);

    if (Option.isNone(decoded))
      throw new Error(`${CREATE_PROJECT_RULE} (failed: ${failedFields(value)})`);

    const code = decoded.value.code.toUpperCase();

    if (RESERVED.has(code)) throw new Error(`\`${code}\` is a reserved project code`);

    const project: ProjectRecord = {
      code,
      title: decoded.value.title,
      description: decoded.value.description ?? null,
      ownerSession: decoded.value.ownerSession ?? null,
      createdAt: at,
      archivedAt: null,
    };

    return this.ctx.storage.transactionSync(() => {
      const prior = sql
        .exec<{ kind: string; result: string }>(
          "SELECT kind, result FROM request WHERE request_key = ?",
          decoded.value.requestId,
        )
        .toArray()[0];

      // A request id answers once: the same request returns the answer the first call wrote, even
      // if the caller now spells the input differently.
      if (prior !== undefined) {
        if (prior.kind !== CREATE_PROJECT)
          throw new Error(
            `The request \`${decoded.value.requestId}\` already answered a \`${prior.kind}\``,
          );

        const stored = Schema.decodeUnknownOption(StoredAnswer)(JSON.parse(prior.result));

        if (Option.isNone(stored))
          throw new Error(`The request \`${decoded.value.requestId}\` holds an invalid answer`);

        return stored.value;
      }

      const taken =
        sql.exec("SELECT 1 FROM project WHERE code = ?", code).toArray()[0] !== undefined;

      if (taken) throw new Error(`Project \`${code}\` already exists`);

      const answer = { project };

      sql.exec(
        `INSERT INTO project (code, title, description, owner_session, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        project.code,
        project.title,
        project.description,
        project.ownerSession,
        project.createdAt,
        project.archivedAt,
      );

      sql.exec(
        `INSERT INTO request (request_key, kind, result, at) VALUES (?, ?, ?, ?)`,
        decoded.value.requestId,
        CREATE_PROJECT,
        JSON.stringify(answer),
        at,
      );

      return answer;
    });
  }

  /**
   * This project's identity, schema version and the counts a header shows. A caller may name the
   * code it means to talk to; a project object answers only for its own name, because the name is
   * its identity and a code passed over RPC never decides which project answers.
   */
  async describe(value: typeof Describe.Type = {}): Promise<DescribeAnswer> {
    const project = this.project("describe");
    const decoded = Schema.decodeUnknownOption(Describe)(value);

    if (Option.isNone(decoded)) throw new Error("Expected { code?: 3 to 6 letters A-Z }");

    const named = decoded.value.code?.toUpperCase();

    if (named !== undefined && named !== project.code)
      throw new Error(
        `This object is \`${this.ctx.id.name}\`, not \`project-${named}\`: a project answers only for its own code`,
      );

    const counts: ProjectCounts = { needsYou: 0, inReview: 0, done: 0, epics: 0 };

    for (const row of project.sql
      .exec<{ status: string; count: number }>(
        "SELECT status, COUNT(*) AS count FROM issue GROUP BY status",
      )
      .toArray()) {
      if (row.status === "needs you") counts.needsYou = row.count;
      else if (row.status === "in review") counts.inReview = row.count;
      else if (row.status === "done") counts.done = row.count;
    }

    counts.epics =
      project.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM epic").toArray()[0]
        ?.count ?? 0;

    return { code: project.code, schemaVersion: project.version, counts };
  }
}
