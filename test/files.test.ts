import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ATTACHMENT_PATH,
  MAX_FILE_BYTES,
  MAX_FILES,
  parseFilesNote,
} from "../src/attachment-files";
import type { Sandbox } from "../src/sandbox";
import { Snapshot } from "../src/transcript";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/**
 * Files attached to a prompt that the model can't read natively go through the real prompt route,
 * the Agent and Sandbox Durable Objects and R2: stored, staged in the sandbox, written before the
 * turn's first file tool reads them, and listed in a note in the prompt. Only the container
 * filesystem is simulated (an in-memory stand-in for Sandbox Files, as in file-tools.test.ts).
 */

function fileError(code: string, operation: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), {
    name: "SandboxFileError",
    code,
    operation,
    path,
    detail: code,
  });
}

function memoryFiles() {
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
    mkdir: async (path: string, options?: { recursive?: boolean }) => {
      if (!options?.recursive && !directories.has(parent(path)))
        throw fileError("ENOENT", "mkdir", path);

      for (let current = path; current !== "/"; current = parent(current)) directories.add(current);
    },
  };
}

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** One Responses stream: a tool call, or the closing message. */
function codexEvents(index: number, call?: { name: string; arguments: unknown }) {
  const item = call
    ? {
        type: "function_call",
        id: `fc_${index}`,
        call_id: `call_${index}`,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      }
    : {
        type: "message",
        id: "msg_files",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Read the files", annotations: [] }],
      };

  const events = [
    {
      type: "response.created",
      response: { id: `resp_${index}`, status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${index}`,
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

const bytes = (text: string) => new TextEncoder().encode(text);
const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));

async function sha256(data: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function createSession() {
  const created = await (
    await SELF.fetch("https://worker/api/sessions", { method: "POST", headers })
  ).json<{ id: string }>();

  const conversation = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.get(`session:${created.id}`),
  );

  return { id: created.id, sandbox: env.SANDBOX.getByName(String(conversation)) };
}

type PromptBody = { content: string; files: { name: string; data: string }[] };

const send = (id: string, body: PromptBody) =>
  SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }),
  });

const snapshot = async (id: string) =>
  Schema.decodeUnknownSync(Snapshot)(
    await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).json(),
  );

/** The text blocks of the session's first user message. */
async function promptBlocks(id: string) {
  const message = (await snapshot(id)).entries
    .flatMap((entry) => entry.model ?? [])
    .find((item) => item.role === "user");

  if (!message || Schema.is(Schema.String)(message.content)) return [];

  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
}

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("stages a CSV and a zip, writes them into the sandbox before the turn reads them, and notes their paths without sending their bytes", async () => {
  const { id, sandbox } = await createSession();
  const filesystem = memoryFiles();

  await runInDurableObject(sandbox, async (instance) => {
    Object.assign(instance, { files: () => Effect.succeed(filesystem) });
  });

  const csv = bytes("region,revenue\nemea,42\napac,17\n");
  // A zip's local file header and arbitrary binary bytes: written exactly, never decoded.
  const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80, 0x7f, 0x00]);
  const csvPath = `/workspace/attachments/${(await sha256(csv)).slice(0, 16)}/usage.csv`;
  const zipPath = `/workspace/attachments/${(await sha256(zip)).slice(0, 16)}/logs.zip`;
  const requests: string[] = [];

  mockFetch(async (url, init) => {
    expect(String(url)).toContain("api.openai.com");
    requests.push(await new Response(init?.body).text());

    // The turn's first tool reads the CSV at the path its note gave.
    return codexEvents(
      requests.length - 1,
      requests.length === 1 ? { name: "read_file", arguments: { path: csvPath } } : undefined,
    );
  });

  const response = await send(id, {
    content: "Which region grew most?",
    files: [
      { name: "usage.csv", data: base64(csv) },
      { name: "logs.zip", data: base64(zip) },
    ],
  });

  expect(response.status).toBe(202);
  await expect.poll(async () => JSON.stringify(await snapshot(id))).toContain("Read the files");

  // Both files are in the sandbox, byte for byte, outside any repository checkout.
  expect(filesystem.files.get(csvPath)).toEqual(csv);
  expect(filesystem.files.get(zipPath)).toEqual(zip);

  // The read_file call found the CSV: written before the tool ran.
  const result = (await snapshot(id)).entries
    .flatMap((entry) => entry.model ?? [])
    .find((message) => message.role === "toolResult");

  expect(result && JSON.stringify(result.content)).toContain("emea,42");
  expect(result?.isError).toBe(false);

  // The prompt keeps the owner's words, then the note listing each file's name, size and path.
  const blocks = await promptBlocks(id);

  expect(blocks[0]).toBe("Which region grew most?");
  expect(parseFilesNote(blocks[1] ?? "")).toEqual([
    { name: "usage.csv", size: csv.length, path: csvPath },
    { name: "logs.zip", size: zip.length, path: zipPath },
  ]);
  expect(blocks[1]).toContain("Read them with your file tools if relevant");

  // The model reads the note, never the bytes.
  expect(requests[0]).toContain(`usage.csv (${csv.length} bytes): ${csvPath}`);
  expect(requests[0]).toContain(`logs.zip (${zip.length} bytes): ${zipPath}`);
  expect(requests[0]).not.toContain(base64(zip));
  expect(requests[0]).not.toContain(base64(csv));

  // Stored once each in R2, content-addressed.
  const stored = await env.SCREENSHOTS.list({ prefix: "attachments/" });

  expect(stored.objects.map((object) => object.key).sort()).toEqual(
    [`attachments/${await sha256(csv)}`, `attachments/${await sha256(zip)}`].sort(),
  );

  // The rail's index shows the owner's words and counts the files.
  const index = await (
    await SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=1000000`, { headers })
  ).json<{ prompts: { text: string; files?: number }[] }>();

  expect(index.prompts).toEqual([
    expect.objectContaining({ text: "Which region grew most?", files: 2 }),
  ]);

  // A restarted container without them gets them back before its next file operation.
  await runInDurableObject(sandbox, async (instance: Sandbox) => {
    filesystem.files.clear();
    await instance.restart();

    const read = await instance.readFile(zipPath);

    expect(JSON.stringify(read)).toContain("PK");
  });
  expect(filesystem.files.get(csvPath)).toEqual(csv);
  expect(filesystem.files.get(zipPath)).toEqual(zip);

  // A file staged while an earlier sync is still writing is written by the next operation, not
  // skipped as already synced.
  const later = bytes("late,file\n");
  const laterKey = `attachments/${await sha256(later)}`;
  const laterPath = `/workspace/attachments/${laterKey.slice(12, 28)}/later.csv`;

  await env.SCREENSHOTS.put(laterKey, later);

  await runInDurableObject(sandbox, async (instance: Sandbox) => {
    const write = filesystem.writeFile;
    let entered!: () => void;
    let release!: () => void;
    const writing = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    filesystem.files.clear();
    await instance.restart();
    filesystem.writeFile = async (path, content) => {
      entered();
      await gate;

      return write(path, content);
    };

    const pending = instance.readFile(csvPath);

    await writing;
    await instance.stageAttachments([{ key: laterKey, size: later.length, path: laterPath }]);
    release();
    await pending;
    filesystem.writeFile = write;
    await instance.readFile(laterPath);
  });
  expect(filesystem.files.get(laterPath)).toEqual(later);

  // A file staged while a stopped container is still starting, after the sync read its list, is
  // written by the next operation too.
  const starting = bytes("starting,file\n");
  const startingKey = `attachments/${await sha256(starting)}`;
  const startingPath = `/workspace/attachments/${startingKey.slice(12, 28)}/starting.csv`;

  await env.SCREENSHOTS.put(startingKey, starting);

  await runInDurableObject(sandbox, async (instance: Sandbox) => {
    let entered!: () => void;
    let release!: () => void;
    const startingUp = new Promise<void>((resolve) => (entered = resolve));
    const started = new Promise<void>((resolve) => (release = resolve));

    filesystem.files.clear();
    await instance.restart();
    // The container's startup: the first files() waits until released.
    Object.assign(instance, {
      files: () =>
        Effect.promise(async () => {
          entered();
          await started;

          return filesystem;
        }),
    });

    const pending = instance.readFile(csvPath);

    await startingUp;
    await instance.stageAttachments([
      { key: startingKey, size: starting.length, path: startingPath },
    ]);
    release();
    await pending;
    await instance.readFile(startingPath);
  });
  expect(filesystem.files.get(startingPath)).toEqual(starting);
});

it("names files safely: traversal, hidden, option-like and control-character names stay one segment under the attachments directory", async () => {
  const { id, sandbox } = await createSession();

  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );

  const names = [
    "../../../etc/passwd",
    "..",
    ".bashrc",
    "-rf notes.txt",
    "C:\\Users\\octocat\\report.docx",
    'line\nbreak<"x">.log',
    `${"a".repeat(200)}.tar.gz`,
    // 244 bytes as sent; NFC decomposes each character into two, 480 bytes before the cap.
    `${"\u0958".repeat(80)}.csv`,
  ];

  const response = await send(id, {
    content: "",
    files: names.map((name, index) => ({ name, data: base64(bytes(`file ${index}`)) })),
  });

  expect(response.status).toBe(202);

  const [note] = await promptBlocks(id);
  const files = parseFilesNote(note ?? "");

  expect(files?.map((file) => file.path.split("/").at(-1))).toEqual([
    "passwd",
    "file",
    "bashrc",
    "_rf notes.txt",
    "report.docx",
    "line break__x__.log",
    `${"a".repeat(193)}.tar.gz`,
    `${"\u0915\u093c".repeat(32)}.csv`,
  ]);

  for (const file of files ?? []) {
    expect(file.path).toMatch(ATTACHMENT_PATH);
    // Within Linux's 255-byte limit on one path component.
    expect(new TextEncoder().encode(file.path.split("/").at(-1)).length).toBeLessThanOrEqual(200);
    expect(file.path.split("/")).not.toContain("..");
  }

  // The owner's names are shown as given, on one line.
  expect(files?.[0].name).toBe("../../../etc/passwd");
  expect(files?.[5].name).toBe('line break<"x">.log');

  // The sandbox writes nowhere else, whatever it is asked to stage.
  const key = `attachments/${"a".repeat(64)}`;

  expect(
    await runInDurableObject(sandbox, (instance: Sandbox) =>
      instance.stageAttachments([
        { key, size: 1, path: "/workspace/attachments/0123456789abcdef/../../../etc/passwd" },
        { key, size: 1, path: "/workspace/attachments/0123456789abcdef/.." },
        { key, size: 1, path: "/workspace/repo/attached.txt" },
        { key: "screenshots/png/x", size: 1, path: "/workspace/attachments/0123456789abcdef/a" },
        { key, size: 1, path: "/workspace/attachments/0123456789abcdef/a.txt" },
      ]),
    ),
  ).toEqual({ staged: 1 });
});

it("refuses files past the per-file, per-message and count limits before reaching the model", async () => {
  const { id } = await createSession();
  const requests: string[] = [];

  mockFetch(async (_, init) => {
    requests.push(await new Response(init?.body).text());

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });

  const objects = async () =>
    (await env.SCREENSHOTS.list({ prefix: "attachments/" })).objects.length;

  const before = await objects();
  const sized = (size: number) => btoa("x".repeat(size));
  const half = sized(MAX_FILE_BYTES / 2 + 3);

  for (const files of [
    // One file past the limit.
    [{ name: "huge.bin", data: sized(MAX_FILE_BYTES + 3) }],
    // Two files that fit alone but not together.
    [
      { name: "a.bin", data: half },
      { name: "b.bin", data: half },
    ],
    // Too many files.
    Array.from({ length: MAX_FILES + 1 }, (_, index) => ({
      name: `${index}.txt`,
      data: btoa("x"),
    })),
    // Empty, nameless or not base64.
    [{ name: "empty.txt", data: "" }],
    [{ name: "", data: btoa("x") }],
    [{ name: "broken.txt", data: "not base64!" }],
  ]) {
    const response = await send(id, { content: "Look", files });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("at most 10 other files");
  }

  expect(requests).toHaveLength(0);
  expect(await objects()).toBe(before);

  // A file at the limit is accepted.
  expect(
    (await send(id, { content: "", files: [{ name: "max.bin", data: sized(MAX_FILE_BYTES) }] }))
      .status,
  ).toBe(202);
});
