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

export type ParityHome = "owner" | "session-object";

type ObservationValue = Schema.Json;

export type Observation = { readonly [key: string]: ObservationValue };

export type ToolArguments = { readonly [key: string]: Schema.Json };

export const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

export const REFRESH = "test-refresh";

type ModelRequest = { readonly outputs: readonly string[]; readonly body: string };

const JSON_OBJECT = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

export const ownerStub = () => env.AGENT.getByName("owner");

export class Home {
  readonly home: ParityHome;

  readonly owner = ownerStub();

  parent = "";

  publicId = "";

  parentConversationId = "";

  localId = "";

  private readonly requests: ModelRequest[] = [];
  private hosting: DurableObjectStub<Agent> | undefined;

  constructor(home: ParityHome) {
    this.home = home;
  }

  get stub(): DurableObjectStub<Agent> {
    if (this.hosting === undefined) throw new Error("call start() before reading `stub`");

    return this.hosting;
  }

  get modelRequests(): readonly ModelRequest[] {
    return this.requests;
  }

  script(implementation: typeof fetch): void {
    this.requests.length = 0;

    mockFetch(async (input, init) => {
      if (modelUrl(input)) this.requests.push(requestFacts(init));

      return implementation(input, init);
    });
  }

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

  async startWeb(
    content: string,
    options: {
      body?: { readonly [key: string]: Schema.Json };
      answer?: string;

      orchestrator?: boolean;
    } = {},
  ): Promise<{ status: number; body: { readonly [key: string]: Schema.Json } }> {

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

  async prompt(content: string, options: { answer?: string } = {}): Promise<void> {
    const result = await this.stub.prompt(this.publicId, content, crypto.randomUUID());

    if (result === undefined) throw new Error(`prompt refused: no such session ${this.publicId}`);

    if ("error" in result) throw new Error(`prompt refused: ${result.error}`);

    await this.settled(options.answer);
  }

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

  async messages(): Promise<readonly ModelMessage[]> {
    return (await this.transcript()).entries.flatMap((entry) => entry.model ?? []);
  }

  async transcript(): Promise<typeof Snapshot.Type> {
    const text = await this.stub.transcript(this.publicId);

    if (text === undefined) throw new Error(`no transcript for ${this.publicId}`);

    return Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));
  }

  async toolResults(): Promise<{ tool: string; isError: boolean; text: string }[]> {
    return (await this.messages())
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        tool: message.toolName ?? "",
        isError: message.isError === true,
        text: messageText(message),
      }));
  }

  async answers(): Promise<string[]> {
    return (await this.messages())
      .filter((message) => message.role === "assistant")
      .map(messageText)
      .filter((text) => text.length > 0);
  }

  toolOutputs(): string[] {
    return this.requests.flatMap((request) => request.outputs);
  }

  prompted(text: string): boolean {
    return this.requests.some((request) => request.body.includes(text));
  }

  route(method: string, path: string, body?: Schema.Json): Promise<Response> {
    return SELF.fetch(`https://worker${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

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

  keys(): Promise<string[]> {
    return runInDurableObject(this.stub, async (_, state) => [
      ...(await state.storage.list()).keys(),
    ]);
  }

  sql<Row extends Record<string, SqlStorageValue>>(query: string): Promise<Row> {
    return runInDurableObject(this.stub, (_, state) => ({
      ...state.storage.sql.exec<Row>(query).one(),
    }));
  }

  sandboxName(): string {
    return this.publicId;
  }

  localConversationId(): string {
    if (this.localId === "") throw new Error("call start() before reading the local id");

    return this.localId;
  }

  parentConversation(): string {
    if (this.parentConversationId === "") throw new Error("call start() before reading the parent");

    return this.parentConversationId;
  }

  static async sandboxFile(filesystem: MemoryFiles, path: string): Promise<string | null> {
    const file = filesystem.files.get(path);

    return file === undefined ? null : new TextDecoder().decode(file);
  }

  async fakeSandbox(name: string): Promise<MemoryFiles> {
    const filesystem = memoryFiles();

    await runInDurableObject(env.SANDBOX.getByName(name), async (instance) => {
      Object.assign(instance, { files: () => Effect.succeed(filesystem) });
    });

    return filesystem;
  }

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
                                                                                          
        draftWatch: draftWatch !== undefined,
        home,
        facts:
          facts === undefined
            ? null
            : {
                title: facts.row.title,
                running: facts.running,
                id: facts.row.id,

                pullRequest: facts.row.pullRequest ?? null,
              },
      };
    });
  }

  private async readRow(): Promise<SavedSession | undefined> {
    const response = await this.route("GET", `/api/sessions/${this.publicId}/row`);

    if (response.status !== 200) return undefined;

    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SavedSession))(
      await response.text(),
    );

    return Option.isNone(parsed) ? undefined : sidebarRow(parsed.value);
  }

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

type ModelMessage = NonNullable<SnapshotMessage>[number];

type SnapshotMessage = (typeof Snapshot.Type)["entries"][number]["model"];

export function messageText(message: ModelMessage): string {
  return Schema.is(Schema.String)(message.content)
    ? message.content
    : message.content.map((block) => block.text ?? "").join("");
}

export function forEachHome(
  name: string,
  scenario: (home: Home) => Promise<Observation>,
  options: {
    expectedGap?: (home: ParityHome) => { reason: string; expect: Observation };

    baseline?: (observation: Observation) => void;
  } = {},
) {
  const observations = new Map<ParityHome, Observation>();

  afterAll(resetSessionHomesForTests);

  for (const home of ["owner", "session-object"] as const) {
    it(`${name} [${home}]`, async () => {
      await prepare(home);

      const run = new Home(home);

      try {
        observations.set(home, normalise(run, await scenario(run)));
      } finally {
        await abortAllDurableObjects();
        vi.restoreAllMocks();
      }
    }, 60_000);
  }

  it(`${name} [parity]`, () => {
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

export async function prepare(home: ParityHome): Promise<void> {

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
                                                                                            
      expires: Date.now() + 30 * 86_400_000,
    }),
  );

  await ownerStub().setSessionObjects(home === "session-object");
}

function modelUrl(input: RequestInfo | URL): string | undefined {
  const url = input instanceof Request ? input.url : String(input);

  return new URL(url).hostname === "api.openai.com" ? url : undefined;
}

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

const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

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

const GITHUB_TASK_ID = /\btool:\d+\b/g;

export function whoIs(home: Home, value: Schema.Json): string {
  const id = String(value);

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

export type Step =
  | { call: { name: string; arguments: () => ToolArguments | Promise<ToolArguments> } }
  | { say: string }
  | { hold: { started: () => void; aborted: () => void } };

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

export function answer(text: string): Response {
  return stream({
    type: "message",
    id: "msg_parity",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
}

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
