import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Papercuts } from "../src/papercuts";
import { remoteRow, type SessionFacts } from "../src/session-facts";
import { resetSessionHomesForTests } from "../src/session-home";
import { sessionObjectNameOf } from "./session-id";
import { Snapshot } from "../src/transcript";
import type { Agent } from "../src/agent";
import { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";
import { resetStorage } from "./storage";
import { mockFetch } from "./titles";

/**
 * Parity: one scenario, run twice against the same worker, compared.
 *
 * Dolly is moving from one `Agent` Durable Object (`owner`) to one object per session. Whether a
 * feature works for a session in its own object used to be established by reading code, and an
 * audit found several broken that way (the `github` tool, pull-request ownership, OAuth refresh,
 * papercuts, MCP) with no test catching any of it. This harness is the test that catches it: a
 * scenario is written once, and runs against
 *
 * - `owner`: the worker spawned the way every session is today, a conversation in `owner`;
 * - `session-object`: the same worker spawned with `settings:session-objects` on, so `owner` mints
 *   the public id and `session-<public id>` adopts and runs it.
 *
 * Each home starts from a full reset, and the scenario returns a small hand-written `Observation`
 * of what is observable from outside: the tool results the model saw, the tools it was offered,
 * `owner`'s sidebar row, the messages delivered to the parent, route statuses and bodies, and named
 * facts about what `owner` stores. The third test compares the two:
 *
 * - with no `expectedGap`, the observations must be deep-equal;
 * - with one, the hosted observation must equal `expectedGap(home).expect` exactly **and** differ
 *   from the owner one, so a pull request that closes the gap fails this test and its author
 *   deletes the `expectedGap` (the failure says so).
 *
 * The list of `expectedGap`s is the remaining work: every one names the code site that has not
 * moved yet.
 */

export type ParityHome = "owner" | "session-object";

/** A value an observation holds: JSON, so two homes' observations compare by value. */
type ObservationValue = Schema.Json;

/** A scenario's result: small, hand-written, and compared between the two homes. */
export type Observation = { readonly [key: string]: ObservationValue };

/** Arguments a scripted tool call passes, as the model would send them. */
export type ToolArguments = { readonly [key: string]: Schema.Json };

/**
 * The access token every scenario's seeded credential carries. It is normalised out of
 * observations, so a token never reaches an expectation or a failure message.
 */
export const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token every scenario's seeded credential carries. */
export const REFRESH = "test-refresh";

/**
 * What one model request tells a scenario: the tool results it saw, and its exact body (so a
 * scenario can assert on the prompt a session was briefed with, which no route exposes).
 */
type ModelRequest = { readonly outputs: readonly string[]; readonly body: string };

/** A JSON object, decoded from a response-body string. */
const JSON_OBJECT = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/** The control plane: the object that hosts every session today. */
export const ownerStub = () => env.AGENT.getByName("owner");

/**
 * One side of a parity scenario: the worker, and the ways to observe it.
 *
 * The same methods mean the same thing in both homes: `stub` is whichever object serves the
 * session, `row()` is the sidebar row `owner` serves for it, `keys()` is what the object hosting it
 * stores. A scenario never asks which home it is in.
 */
export class Home {
  readonly home: ParityHome;

  /** The control plane: the sidebar, the shared stores and the model settings. */
  readonly owner = ownerStub();

  /** The parent session the worker is spawned from: a real session in `owner`. */
  parent = "";

  /** The worker's public id: its conversation id in `owner`, its UUID in a session object. */
  publicId = "";

  /**
   * The parent's conversation id in `owner`, read before the spawn: the id the child's briefing
   * names, and the id a scripted tool call needs. Reading it from inside a fetch handler would be
   * Durable Object I/O on behalf of another object, which Workers refuses.
   */
  parentConversationId = "";

  /** The session's local conversation id in the object hosting it (its own Pi integer). */
  localId = "";

  private readonly requests: ModelRequest[] = [];
  private hosting: DurableObjectStub<Agent> | undefined;

  constructor(home: ParityHome) {
    this.home = home;
  }

  /** The object that hosts the session under test. */
  get stub(): DurableObjectStub<Agent> {
    if (this.hosting === undefined) throw new Error("call start() before reading `stub`");

    return this.hosting;
  }

  /** The model requests the fake provider received, oldest first. */
  get modelRequests(): readonly ModelRequest[] {
    return this.requests;
  }

  /**
   * Install the scripted network for this home: the fake provider, plus whatever HTTP the scenario
   * fakes (GitHub, an MCP server, a token refresh). Title requests are answered by `mockFetch`
   * before the script sees them, exactly as the other suites do.
   */
  script(implementation: typeof fetch): void {
    this.requests.length = 0;

    mockFetch(async (input, init) => {
      if (modelUrl(input)) this.requests.push(requestFacts(init));

      return implementation(input, init);
    });
  }

  /**
   * Spawn the worker with `content` as its first prompt, then wait for the run to end.
   *
   * `answer` is the final answer the scripted model gives: the run is over when it lands in the
   * transcript. Without it, the run is over when the transcript's last model message is an
   * assistant message, which is also how a failed run ends.
   */
  async start(
    content: string,
    options: { answer?: string; orchestrator?: boolean } = {},
  ): Promise<void> {
    const created = await this.owner.createSession({
      ...(options.orchestrator === true && { orchestrator: true }),
    });

    if (!("id" in created)) throw new Error(`owner refused to create a session: ${created.error}`);

    this.parent = created.id;
    this.parentConversationId = await this.parentsConversation();

    const spawned = await this.owner.spawnChild(this.parent, {
      content,
      requestId: crypto.randomUUID(),
    });

    if (!spawned || "error" in spawned)
      throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

    this.publicId = spawned.id;
    this.hosting =
      this.home === "owner" ? this.owner : env.AGENT.getByName(sessionObjectNameOf(spawned.id));
    this.localId =
      this.home === "owner"
        ? this.publicId
        : String(
            await runInDurableObject(
              this.hosting,
              // SAFETY: a session object's adoption record is that object's own `AdoptedSession`
              // (agent.ts), and the conversation it names is a Pi conversation id.
              (agent) => (agent["adopted"] as { conversation: number } | undefined)?.conversation,
            ),
          );

    await this.settled(options.answer);
  }

  /**
   * Start a session the way the web app's composer does, through the real routes: `POST
   * /api/sessions`, then the first prompt on `POST /api/sessions/:id/messages`.
   *
   * The local home runs it with the `web` switch off, so `owner` hosts the session as it does on
   * main; the object home turns that switch on, so the same POST creates the session in an object of
   * its own. The switch is `owner`'s own setting either way — a scenario cannot ask for a home.
   *
   * The first prompt is the owner's own words, not a spawn's briefing, so a web session has no
   * parent: `parent` stays empty and nothing nests its row. The answer is the POST's own, status and
   * body included, because both homes must produce it alike.
   */
  async startWeb(
    content: string,
    options: {
      body?: { readonly [key: string]: Schema.Json };
      answer?: string;
      /**
       * Start it as an orchestrator. Its kind's own switch is the one turned on for the object home
       * — `orchestrator`, never `web`, and never both — so a scenario also proves which one moved it.
       */
      orchestrator?: boolean;
    } = {},
  ): Promise<{ status: number; body: { readonly [key: string]: Schema.Json } }> {
    // The switch, from `owner`'s own setting: on for the object home, and untouched for the local
    // one, which `prepare` left off — a scenario cannot choose a home any other way.
    if (this.home === "session-object")
      await this.owner.setSessionObjects(
        true,
        undefined,
        options.orchestrator === true ? { orchestrator: true } : { web: true },
      );

    const created = await this.route("POST", "/api/sessions", {
      requestId: crypto.randomUUID(),
      ...(options.orchestrator === true && { orchestrator: true }),
      ...options.body,
    });

    const text = await created.text();
    const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_OBJECT)(text));

    if (decoded === undefined)
      throw new Error(`the start answered no JSON object: ${created.status} ${text}`);

    if (created.status !== 201) throw new Error(`the start was refused: ${created.status} ${text}`);

    const id = decoded["id"];

    if (!Schema.is(Schema.String)(id)) throw new Error(`the start answered no id: ${text}`);

    this.publicId = id;
    this.hosting =
      this.home === "owner" ? this.owner : env.AGENT.getByName(sessionObjectNameOf(id));
    this.localId =
      this.home === "owner"
        ? await this.ownerConversation(id)
        : String(
            await runInDurableObject(
              this.hosting,
              // SAFETY: a session object's adoption record is that object's own `AdoptedSession`
              // (agent.ts), and the conversation it names is a Pi conversation id.
              (agent) => (agent["adopted"] as { conversation: number } | undefined)?.conversation,
            ),
          );

    const sent = await this.route("POST", `/api/sessions/${id}/messages`, {
      content,
      requestId: crypto.randomUUID(),
    });

    if (sent.status !== 202) throw new Error(`the first prompt was refused: ${sent.status}`);

    await this.settled(options.answer);

    return { status: created.status, body: decoded };
  }

  /** Send one more message to the session, through the object that hosts it. */
  async prompt(content: string, options: { answer?: string } = {}): Promise<void> {
    const result = await this.stub.prompt(this.publicId, content, crypto.randomUUID());

    if (result === undefined) throw new Error(`prompt refused: no such session ${this.publicId}`);

    if ("error" in result) throw new Error(`prompt refused: ${result.error}`);

    await this.settled(options.answer);
  }

  /** Wait until the session's current run has ended, having answered `answer` when given. */
  async settled(answer?: string): Promise<void> {
    await expect
      .poll(
        async () => {
          const messages = await this.messages();
          const last = messages.at(-1);

          if (last === undefined || last.role !== "assistant") return "running";

          if (answer === undefined) return "settled";

          return messages.some(
            (message) => message.role === "assistant" && messageText(message).includes(answer),
          )
            ? "settled"
            : `no answer containing ${JSON.stringify(answer)}`;
        },
        { timeout: 30_000, interval: 100 },
      )
      .toBe("settled");
  }

  /** Everything the model saw in this session's conversation, oldest first. */
  async messages(): Promise<readonly ModelMessage[]> {
    return (await this.transcript()).entries.flatMap((entry) => entry.model ?? []);
  }

  /** The transcript the object hosting the session serves, decoded. */
  async transcript(): Promise<typeof Snapshot.Type> {
    const text = await this.stub.transcript(this.publicId);

    if (text === undefined) throw new Error(`no transcript for ${this.publicId}`);

    return Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));
  }

  /** The tool results the model was handed: what each tool returned, as the model read it. */
  async toolResults(): Promise<{ tool: string; isError: boolean; text: string }[]> {
    return (await this.messages())
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        tool: message.toolName ?? "",
        isError: message.isError === true,
        text: messageText(message),
      }));
  }

  /** Every answer the model gave in this session (its textual assistant messages). */
  async answers(): Promise<string[]> {
    return (await this.messages())
      .filter((message) => message.role === "assistant")
      .map(messageText)
      .filter((text) => text.length > 0);
  }

  /** The tool results the model was handed, as the raw output the provider sent back. */
  toolOutputs(): string[] {
    return this.requests.flatMap((request) => request.outputs);
  }

  /**
   * Whether a model request carried `text` anywhere in its body: how a scenario reads a session's
   * briefing, which no route serves (the system prompt is assembled in the object that runs it).
   */
  prompted(text: string): boolean {
    return this.requests.some((request) => request.body.includes(text));
  }

  /** One call through the real Worker routes, as the web app makes it. */
  route(method: string, path: string, body?: Schema.Json): Promise<Response> {
    return SELF.fetch(`https://worker${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /**
   * `owner`'s sidebar row for the session, in the one shape both homes can produce: what
   * `remoteRow` (session-facts.ts) keeps and decides, so a row's own workspace fields, which a
   * scope decides for a local row, are not compared.
   *
   * It is read through the route the web app reads (`GET /api/sessions/:id/row`), which answers a
   * remote session from the facts its own object pushed. A session object pushes those facts on a
   * coalesced timer (`REMOTE_FACTS_COALESCE_MS`, 250 ms), so a row that exists can still be the one
   * from before the change under test — and two equal reads 100 ms apart fit inside that window, so
   * repeated values are not evidence the push arrived. `settled` names the fact the scenario is
   * waiting for (the title it renamed to, `running` cleared after an abort); the poll gives the push
   * up to three seconds to land and then returns the row as it is, so a home that never converges is
   * recorded in the observation instead of being hidden by a wait.
   */
  async row(settled: (row: SavedSession) => boolean = () => true): Promise<SavedSession> {
    let latest: SavedSession | undefined;

    await expect
      .poll(
        async () => {
          const read = await this.readRow();

          latest = read;

          return read === undefined ? "no row" : read.id;
        },
        { timeout: 20_000, interval: 100 },
      )
      .toBe(this.publicId);

    const first = latest;

    if (first === undefined) throw new Error(`no sidebar row for ${this.publicId}`);

    let row = first;
    const deadline = Date.now() + 3_000;

    while (!settled(row) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));

      row = (await this.readRow()) ?? row;
    }

    return row;
  }

  /**
   * Forget the pull requests this scenario opened, in `owner` and in the object that hosts the
   * session.
   *
   * An opened pull request arms a draft sweep in `owner` (`draft-watch:next`, plus the `pr-owner:`
   * records it walks). Left behind, the sweep runs on `owner`'s next wake — a later test's reset —
   * and fails there for want of the App this scenario lent, which reads as a fault in that test.
   * The scenario reads the records it came for first, then clears this work and its alarm.
   */
  async clearPullRequestWork(): Promise<void> {
    for (const stub of [this.stub, this.owner]) {
      await runInDurableObject(stub, async (_, state) => {
        for (const prefix of ["pr-owner:", "session-created-pr:"]) {
          for (const key of (await state.storage.list({ prefix })).keys()) {
            await state.storage.delete(key);
          }
        }

        await state.storage.delete("draft-watch:next");
        await state.storage.deleteAlarm();
      });
    }
  }

  /** The key-value keys of the object that hosts the session. */
  keys(): Promise<string[]> {
    return runInDurableObject(this.stub, async (_, state) => [
      ...(await state.storage.list()).keys(),
    ]);
  }

  /** This object's SQLite rows for one query, as the stores the session writes would show. */
  sql<Row extends Record<string, SqlStorageValue>>(query: string): Promise<Row> {
    return runInDurableObject(this.stub, (_, state) => ({
      ...state.storage.sql.exec<Row>(query).one(),
    }));
  }

  /**
   * The session's name in its own object: the id its sandbox and branch carry. In `owner` that is
   * its conversation id; in a session object it is the public id, never the local conversation id,
   * which is a small integer another object's session shares.
   */
  sandboxName(): string {
    return this.publicId;
  }

  /** The session's local conversation id in the object that hosts it (its own Pi integer). */
  localConversationId(): string {
    if (this.localId === "") throw new Error("call start() before reading the local id");

    return this.localId;
  }

  /** The parent's conversation id in `owner`: the id its sandbox and branch were named by. */
  parentConversation(): string {
    if (this.parentConversationId === "") throw new Error("call start() before reading the parent");

    return this.parentConversationId;
  }

  /** What a sandbox's container filesystem holds at `path`, or null when it holds nothing there. */
  static async sandboxFile(filesystem: MemoryFiles, path: string): Promise<string | null> {
    const file = filesystem.files.get(path);

    return file === undefined ? null : new TextDecoder().decode(file);
  }

  /**
   * Replace one sandbox's container filesystem with an in-memory one, so a file tool can run
   * without a container (as test/file-tools.test.ts does). Returns the files it holds.
   */
  async fakeSandbox(name: string): Promise<MemoryFiles> {
    const filesystem = memoryFiles();

    await runInDurableObject(env.SANDBOX.getByName(name), async (instance) => {
      Object.assign(instance, { files: () => Effect.succeed(filesystem) });
    });

    return filesystem;
  }

  /**
   * Named facts about what `owner` stores, the control plane every session shares: the papercut
   * store, the credentials, the MCP servers, the pull requests a session owns, the facts a session
   * object pushed, and the home it recorded.
   *
   * A scenario reports only the facts its own feature is about.
   */
  async ownerView(): Promise<OwnerView> {
    return runInDurableObject(this.owner, async (_, state) => {
      const papercuts = new Papercuts(state.storage.sql).list().entries.map((entry) => ({
        message: entry.message,
        resolved: entry.resolved_at !== undefined,
        ...(entry.area !== undefined && { area: entry.area }),
      }));

      const credentials = Object.fromEntries(
        (
          await state.storage.list<{ access: string; refresh: string; expires: number }>({
            prefix: "credential:",
          })
        ).entries(),
      );

      const servers = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))(
          await state.storage.get("mcp:servers"),
        ),
      );

      const facts = await state.storage.get<SessionFacts>(`remote-facts:${this.publicId}`);
      const home = await state.storage.get<string>(`home:${this.publicId}`);

      const pullOwners = Object.fromEntries(
        Array.from(
          (await state.storage.list<number>({ prefix: "pr-owner:" })).entries(),
          ([key, value]) => [key, String(value)],
        ),
      );

      const draftWatch = await state.storage.get("draft-watch:next");

      return {
        papercuts,
        credentials: Object.fromEntries(
          Object.entries(credentials).map(([key, value]) => [
            key.slice("credential:".length),
            value,
          ]),
        ),
        mcpServers: Object.keys(servers ?? {}).sort(),
        pullOwners,
        // The draft sweep's deadline, which is `owner`'s work whatever hosts the session.
        draftWatch: draftWatch !== undefined,
        home,
        facts:
          facts === undefined
            ? null
            : {
                title: facts.row.title,
                running: facts.running,
                id: facts.row.id,
                // The pull request the push kept (`owner`'s own claim decides: sessionFacts), so a
                // scenario can wait for it before asking for the list that caches its GitHub read.
                pullRequest: facts.row.pullRequest ?? null,
              },
      };
    });
  }

  /** One read of `owner`'s row for the session, or undefined when it serves none yet. */
  private async readRow(): Promise<SavedSession | undefined> {
    const response = await this.route("GET", `/api/sessions/${this.publicId}/row`);

    if (response.status !== 200) return undefined;

    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSession))(
      await response.text(),
    );

    return Option.isNone(parsed) ? undefined : sidebarRow(parsed.value);
  }

  /** The conversation id `owner` records for one of its own sessions, under `session:<public id>`. */
  private async ownerConversation(publicId: string): Promise<string> {
    const id = await runInDurableObject(this.owner, (_, state) =>
      state.storage.get(`session:${publicId}`),
    );

    if (id === undefined) throw new Error(`owner holds no conversation for ${publicId}`);

    return String(id);
  }

  private async parentsConversation(): Promise<string> {
    const id = await runInDurableObject(this.owner, (_, state) =>
      state.storage.get(`session:${this.parent}`),
    );

    if (id === undefined) throw new Error(`owner holds no conversation for ${this.parent}`);

    return String(id);
  }
}

/** What `owner` stores, as `Home.ownerView` reports it. */
export type OwnerView = {
  readonly papercuts: readonly { message: string; resolved: boolean; area?: string }[];
  readonly credentials: {
    readonly [provider: string]: {
      readonly access: string;
      readonly refresh: string;
      readonly expires: number;
    };
  };
  readonly mcpServers: readonly string[];
  readonly pullOwners: { readonly [key: string]: string };
  readonly draftWatch: boolean;
  readonly home: string | undefined;
  readonly facts: {
    readonly title: string;
    readonly running: boolean;
    readonly id: string;
    readonly pullRequest: { readonly repository: string; readonly number: number } | null;
  } | null;
};

/** One model message, as the Snapshot schema decodes it. */
type ModelMessage = NonNullable<SnapshotMessage>[number];

/** The optional model messages of one transcript entry. */
type SnapshotMessage = (typeof Snapshot.Type)["entries"][number]["model"];

/** One message's text: its content, whether the provider sent a string or blocks. */
export function messageText(message: ModelMessage): string {
  return Schema.is(Schema.String)(message.content)
    ? message.content
    : message.content.map((block) => block.text ?? "").join("");
}

/**
 * A scenario in both homes, then the comparison.
 *
 * `name [owner]` and `name [session-object]` run it; `name [parity]` compares their observations.
 * `expectedGap` records a difference main has today (and names the code site that has not moved):
 * the hosted observation must equal its `expect` and must differ from the owner one, so closing the
 * gap fails the parity test with "recorded gap closed" instead of silently passing.
 */
export function forEachHome(
  name: string,
  scenario: (home: Home) => Promise<Observation>,
  options: {
    expectedGap?: (home: ParityHome) => { reason: string; expect: Observation };
    /**
     * What the feature does today, asserted on the `owner` home's observation: the baseline the
     * programme promises to preserve. It keeps a scenario honest — without it, two homes that fail
     * the same way would compare equal and pass.
     */
    baseline?: (observation: Observation) => void;
  } = {},
) {
  const observations = new Map<ParityHome, Observation>();

  // Leave the isolate as cold as the scenarios found it: the routing gate caches answers for the
  // module's life, and a later file must not inherit a warm "homes exist" from these.
  afterAll(resetSessionHomesForTests);

  for (const home of ["owner", "session-object"] as const) {
    // The harness prepares each home itself; `meta.prepared` tells a file-level hook not to.
    it(`${name} [${home}]`, { meta: { prepared: true }, timeout: 60_000 }, async () => {
      await prepare(home);

      const run = new Home(home);

      try {
        observations.set(home, normalise(run, await scenario(run)));
      } finally {
        await abortAllDurableObjects();
        vi.restoreAllMocks();
      }
    });
  }

  it(`${name} [parity]`, { meta: { prepared: true } }, () => {
    const owner = observations.get("owner");
    const hosted = observations.get("session-object");

    if (owner === undefined || hosted === undefined)
      throw new Error(
        `the ${owner === undefined ? "owner" : "session-object"} run recorded no observation, so "${name}" has nothing to compare`,
      );

    options.baseline?.(owner);

    const gap = options.expectedGap?.("session-object");

    if (gap === undefined) {
      expect(hosted).toEqual(owner);

      return;
    }

    const closed = (() => {
      try {
        expect(hosted).toEqual(owner);

        return true;
      } catch {
        return false;
      }
    })();

    if (closed)
      throw new Error(`recorded gap closed: delete this expectedGap for "${name}" (${gap.reason})`);

    expect(hosted).toEqual(gap.expect);
  });
}

/**
 * Full reset per home: empty Durable Object storage, the owner's credential and sign-in re-seeded,
 * a cold routing gate (session-home.ts caches answers per isolate, and the "no homes" answer for a
 * minute), and the setting this home needs.
 *
 * Exported for a test that is about one home only and has nothing to compare across the two, such as
 * the row route's answer against the one `owner` gives for the same session.
 */
export async function prepare(home: ParityHome): Promise<void> {
  // Stop every object first: a stopped object keeps its storage, and `resetStorage` wakes then
  // clears it, so this leaves no cached row, adoption record or gate answer behind.
  await abortAllDurableObjects();
  await resetStorage();
  resetSessionHomesForTests();
  vi.restoreAllMocks();
  await signIn();

  await runInDurableObject(ownerStub(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,
      // Outlives the scenario, so no OAuth refresh is attempted (scenario 6 seeds its own).
      expires: Date.now() + 30 * 86_400_000,
    }),
  );

  // The session-object home keeps the worker spawns `start` runs on; `startWeb` turns the web
  // creation's own switch on when a scenario starts one, so the owner home, and a scenario that
  // only spawns, stay as `prepare` left them.
  await ownerStub().setSessionObjects(home === "session-object");
}

/** The URL of a model request, or undefined for any other fetch (GitHub, MCP, an OAuth refresh). */
function modelUrl(input: RequestInfo | URL): string | undefined {
  const url = input instanceof Request ? input.url : String(input);

  return new URL(url).hostname === "api.openai.com" ? url : undefined;
}

/**
 * The facts one model request carries, when the provider sent the body as a string.
 *
 * A `Request`'s body is never read here: the provider runs inside a Durable Object, and reading a
 * stream it owns from a fetch stub fails with "Cannot perform I/O on behalf of a different Durable
 * Object". The provider passes a JSON string, so nothing is lost.
 *
 * The request carries no tool list (checked on this code path): the harness keeps its toolset to
 * itself, so whether a tool is offered is observed where a call meets it — an unknown tool is
 * refused with "Tool <name> is not available".
 */
function requestFacts(init: RequestInit | undefined): ModelRequest {
  const text = init?.body;

  if (!Schema.is(Schema.String)(text)) return { outputs: [], body: "" };

  const parsed = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_OBJECT)(text));

  if (parsed === undefined) return { outputs: [], body: text };

  const input = parsed["input"];

  return {
    body: text,
    outputs: (isJsonArray(input) ? input : []).flatMap((item) =>
      isJsonObject(item) &&
      item["type"] === "function_call_output" &&
      Schema.is(Schema.String)(item["output"])
        ? [item["output"]]
        : [],
    ),
  };
}

/** A row as the sidebar sees it, through the one shape both homes produce (`remoteRow`). */
function sidebarRow(row: SavedSession): SavedSession {
  return remoteRow(
    {
      publicId: row.id,
      row,
      running: row.running === true,
      ...(row.activity !== undefined && { activity: row.activity }),
    },
    row.parentId,
  );
}

/** An ISO timestamp: a clock in a route body or an evidence block. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

/** A UUID that is not this session or its parent: another id this home minted. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A JSON object, as `Schema.Json`'s object case. */
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

/** A JSON array, as `Schema.Json`'s array case. */
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

/**
 * Replace what is per-home and can never be equal — the session's own id in every form, its
 * parent's, other minted ids, and clocks — and nothing else. Two observations that differ in any
 * other number are meant to differ.
 *
 * An id is replaced where an id is used: as a whole value, backticked in prose, quoted in JSON, or
 * as a branch name. It is not replaced inside arbitrary text, because `owner` names a local
 * session by its conversation id — a small integer — and blind substitution would rewrite every
 * "2" in a transcript. A bare number is never replaced either: a count is not an id.
 */
export function normalise(home: Home, observation: Observation): Observation {
  const ids: [string, string][] = [
    [home.publicId, "<self>"],
    [home.localId, "<self>"],
    [home.parent, "<parent>"],
  ];

  const text = (value: string) => {
    let result = value;

    for (const [id, name] of ids) {
      if (id.length === 0) continue;

      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      // A whole-value id is replaced only for an id that is not a bare number: `owner` names a
      // local session by a small integer, and a count that happens to equal it is not that session.
      if (result.trim() === id && !/^\d+$/.test(id)) result = name;
      else
        result = result
          .replace(new RegExp(`\`${escaped}\``, "g"), `\`${name}\``)
          .replace(new RegExp(`"${escaped}"`, "g"), `"${name}"`)
          .replace(new RegExp(`dolly/session-${escaped}\\b`, "g"), `dolly/session-${name}`);
    }

    return result
      .replace(GITHUB_TASK_ID, "tool:<task>")
      .split(ACCESS)
      .join("<access>")
      .split(REFRESH)
      .join("<refresh>")
      .replace(UUID, "<id>")
      .replace(/\b\d{13}\b/g, "<ms>")
      .replace(ISO_TIME, "<time>");
  };

  // SAFETY: an observation is a JSON object, and `walk` maps an object's entries one for one.
  return walk(observation, text) as Observation;
}

/** A task id is per object: `tool:<n>` names the run that sent a message, never a fact to compare. */
const GITHUB_TASK_ID = /\btool:\d+\b/g;

/**
 * A scenario's own named fact about an id `owner` stored: which session it names. It is compared
 * instead of the id itself, because the same session is a UUID in one home and a small integer in
 * the other.
 */
export function whoIs(home: Home, value: Schema.Json): string {
  const id = String(value);

  // Only the public id names the session in `owner`: an owner-side record resolves its value there,
  // where the local conversation id of an adopted session (a small integer) names another session
  // entirely — the parent, when the two objects' first conversations collide. Accepting it would
  // report a record that hands a pull request's review findings to the parent as the worker's own.
  if (id === home.publicId) return "the session";

  return id === home.parent ? "the parent" : "another session";
}

function walk(value: ObservationValue, text: (value: string) => string): ObservationValue {
  if (Schema.is(Schema.String)(value)) return text(value);

  if (Schema.is(Schema.Number)(value)) return value >= 1e12 ? "<ms>" : value;

  if (isJsonArray(value)) return value.map((item) => walk(item, text));

  if (isJsonObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, text)]));

  return value;
}

/** A container filesystem in memory, with Linux error semantics (as test/file-tools.test.ts). */
export type MemoryFiles = {
  files: Map<string, Uint8Array>;
  stat: (path: string) => Promise<{ type: string; size: bigint }>;
  readFile: (path: string) => Promise<Response>;
  writeFile: (path: string, content: string | ReadableStream<Uint8Array>) => Promise<void>;
  mkdir: (path: string) => Promise<void>;
  readdir: (path: string) => Promise<{ entries: { name: string; type: "file" }[] }>;
  exists: (path: string) => Promise<boolean>;
  rm: (path: string) => Promise<void>;
};

function fileError(code: string, operation: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), {
    name: "SandboxFileError",
    code,
    operation,
    path,
    detail: code,
  });
}

function memoryFiles(): MemoryFiles {
  const files = new Map<string, Uint8Array>();
  const directories = new Set(["/", "/workspace"]);
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

  return {
    files,
    stat: async (path: string) => {
      const file = files.get(path);

      if (file) return { type: "file", size: BigInt(file.byteLength) };

      if (directories.has(path)) return { type: "directory", size: 4096n };

      throw fileError("ENOENT", "stat", path);
    },
    readFile: async (path: string) => {
      const file = files.get(path);

      if (!file) throw fileError("ENOENT", "readFile", path);

      return new Response(file);
    },
    writeFile: async (path: string, content: string | ReadableStream<Uint8Array>) => {
      if (!directories.has(parent(path))) throw fileError("ENOENT", "writeFile", path);

      files.set(path, new Uint8Array(await new Response(content).arrayBuffer()));
    },
    mkdir: async (path: string) => {
      directories.add(path);
    },
    readdir: async (path: string) => {
      const names = new Set<string>();

      for (const file of files.keys())
        if (parent(file) === path) names.add(file.slice(path === "/" ? 1 : path.length + 1));

      return { entries: [...names].map((name) => ({ name, type: "file" as const })) };
    },
    exists: async (path: string) => files.has(path) || directories.has(path),
    rm: async (path: string) => {
      files.delete(path);
    },
  };
}

/**
 * Store a GitHub App configuration in `owner`, as a completed App setup leaves it: the App, the
 * account allowlist and the enrolled repositories are `owner`'s, wherever the session asking runs.
 */
export async function connectApp(app: {
  id: number;
  slug: string;
  pem: string;
  webhook_secret?: string;
  owner: { login: string };
}): Promise<void> {
  await runInDurableObject(ownerStub(), (_, state) =>
    state.storage.put({
      "github:connected": { app },
      "github:accounts": [app.owner.login],
      "github:repositories": [],
      "github:ingress": "https://ingress.example/hooks/github",
    }),
  );
}

/**
 * An `owner` credential that has already expired: seeded by the OAuth-refresh scenario, which is
 * about whether the run refreshes it (in `owner`) or fails (where the write has no home yet).
 */
export async function expiredCredential(expires = 0): Promise<void> {
  await runInDurableObject(ownerStub(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: "expired-access",
      refresh: "old-refresh",
      expires,
      clientId: "app_dolly_registered",
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  );
}

/**
 * One step of a scripted model turn: call a tool, answer in text, or hold the request open.
 *
 * A `hold` step never answers: it reports when the request reached the provider (`started`) and
 * when its signal was aborted (`aborted`), so a scenario can prove a route really cancelled a run.
 */
export type Step =
  | { call: { name: string; arguments: () => ToolArguments | Promise<ToolArguments> } }
  | { say: string }
  | { hold: { started: () => void; aborted: () => void } };

/** A message item of a Codex Responses stream. */
type CodexItem = {
  readonly type: string;
  readonly id: string;
  readonly role?: string;
  readonly status?: string;
  readonly content?: readonly {
    readonly type: string;
    readonly text: string;
    readonly annotations: readonly never[];
  }[];
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
};

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
export function answer(text: string): Response {
  return stream({
    type: "message",
    id: "msg_parity",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
}

/** A Codex Responses SSE stream calling `name` with `args`, as the fake provider answers. */
export function toolCall(name: string, args: ToolArguments): Response {
  return stream({
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  });
}

function stream(item: CodexItem): Response {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_parity", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parity",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/**
 * The scripted model: one step per model request, in order. A step's arguments are built when the
 * request is answered, so a step can name an id the scenario only learns after the spawn.
 *
 * A request past the end repeats the last step when it is an answer, and fails the request
 * otherwise: an extra model round the scenario did not plan is a mistake, not something to answer.
 */
export function scripted(steps: readonly Step[]): typeof fetch {
  let next = 0;

  return async (_input, init) => {
    const step = steps[Math.min(next, steps.length - 1)];

    if (step === undefined) throw new Error("the scripted model has no steps");

    next += 1;

    if (next > steps.length && "call" in step)
      throw new Error(`the scripted model was asked for round ${next}, past ${steps.length} steps`);

    if ("hold" in step)
      return new Promise<Response>((_, reject) => {
        step.hold.started();

        init?.signal?.addEventListener(
          "abort",
          () => {
            step.hold.aborted();
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });

    return "say" in step ? answer(step.say) : toolCall(step.call.name, await step.call.arguments());
  };
}
