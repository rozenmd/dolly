import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { isLocalConversationId, parsePublicId } from "../src/session-id";
import {
  SESSION_OBJECT_PARENTS_MAX,
  SESSION_OBJECTS_KEY,
  sessionObjectKindEnabled,
  storedSessionObjects,
  type SessionObjectsSetting,
} from "../src/session-remote";
import { CHIEF_KEY } from "../src/chief";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { SESSION_ORIGIN_PREFIX } from "../src/session-origin";
import { headers, signIn } from "./session";
import { asPublicId } from "./session-id";

const owner = () => env.AGENT.getByName("owner");

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type MalformedStoredValue = { enabled: boolean; parents: string };

type MalformedSwitchValue = {
  enabled: boolean;
  parents?: readonly string[];
  web: string;
  orchestrator: number;
  automation: number;
  chief: string;
  github: string;
};

type LaterBuildValue = SessionObjectsSetting & { aFieldFromALaterBuild: string };

type StoredValue =
  | boolean
  | SessionObjectsSetting
  | MalformedStoredValue
  | MalformedSwitchValue
  | LaterBuildValue;

type SessionObjectsBody = {
  enabled: boolean | string;
  parents?: unknown;
  web?: unknown;
  orchestrator?: unknown;
  automation?: unknown;
  chief?: unknown;
  github?: unknown;
  extra?: unknown;
};

const url = "https://worker/api/settings/session-objects";
const get = () => SELF.fetch(url, { headers });

const put = (body: SessionObjectsBody) =>
  SELF.fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });

function readRaw() {
  return runInDurableObject(owner(), (_, state) => state.storage.get<unknown>(SESSION_OBJECTS_KEY));
}

function readKey<T>(key: string) {
  return runInDurableObject(owner(), (_, state) => state.storage.get<T>(key));
}

function keysWithPrefix(prefix: string) {
  return runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix })).keys(),
  ]);
}

function store(value: StoredValue) {
  return runInDurableObject(owner(), (_, state) => state.storage.put(SESSION_OBJECTS_KEY, value));
}

function readSetting() {
  return runInDurableObject(owner(), (_, state) => storedSessionObjects(state.storage));
}

function singleKey(call: readonly unknown[]): string {
  return String(call[0]);
}

const PreviousBuildParentId = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.makeFilter((id) => parsePublicId(id) !== undefined || isLocalConversationId(id)),
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((id: string) => id.toLowerCase()),
    encode: SchemaGetter.transform((id: string) => id),
  }),
);

const PreviousBuildParents = Schema.optional(
  Schema.Array(PreviousBuildParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
);

const PreviousBuildStoredSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
});

async function previousBuildSetting(stored: StoredValue): Promise<SessionObjectsSetting> {
  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(PreviousBuildStoredSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
  };
}

const BaseBuildStoredSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
  web: Schema.optional(Schema.Unknown),
  orchestrator: Schema.optional(Schema.Unknown),
});

async function baseBuildSetting(stored: StoredValue): Promise<SessionObjectsSetting> {
  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(BaseBuildStoredSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
    ...(decoded.value.web !== undefined && { web: decoded.value.web === true }),
    ...(decoded.value.orchestrator !== undefined && {
      orchestrator: decoded.value.orchestrator === true,
    }),
  };
}

const ChiefSkewStoredSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
  web: Schema.optional(Schema.Unknown),
  orchestrator: Schema.optional(Schema.Unknown),
  automation: Schema.optional(Schema.Unknown),
});

async function chiefSkewSetting(stored: StoredValue): Promise<SessionObjectsSetting> {
  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(ChiefSkewStoredSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
    ...(decoded.value.web !== undefined && { web: decoded.value.web === true }),
    ...(decoded.value.orchestrator !== undefined && {
      orchestrator: decoded.value.orchestrator === true,
    }),
    ...(decoded.value.automation !== undefined && {
      automation: decoded.value.automation === true,
    }),
  };
}

const ChiefSkewBody = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
  web: Schema.optional(Schema.Boolean),
  orchestrator: Schema.optional(Schema.Boolean),
  automation: Schema.optional(Schema.Boolean),
});

function chiefSkewBodyAccepts(body: string) {
  return Option.isSome(
    Schema.decodeUnknownOption(Schema.fromJsonString(ChiefSkewBody), {
      onExcessProperty: "error",
    })(body),
  );
}

function chiefSkewWrite(
  enabled: boolean,
  parents: readonly string[] | undefined,
  kinds: { web?: boolean; orchestrator?: boolean; automation?: boolean },
): SessionObjectsSetting {
  return {
    enabled: enabled === true,
    ...(parents !== undefined && { parents }),
    ...(kinds.web !== undefined && { web: kinds.web === true }),
    ...(kinds.orchestrator !== undefined && { orchestrator: kinds.orchestrator === true }),
    ...(kinds.automation !== undefined && { automation: kinds.automation === true }),
  };
}

const GithubSkewStoredSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
  web: Schema.optional(Schema.Unknown),
  orchestrator: Schema.optional(Schema.Unknown),
  automation: Schema.optional(Schema.Unknown),
  chief: Schema.optional(Schema.Unknown),
});

async function githubSkewSetting(stored: StoredValue): Promise<SessionObjectsSetting> {
  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(GithubSkewStoredSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
    ...(decoded.value.web !== undefined && { web: decoded.value.web === true }),
    ...(decoded.value.orchestrator !== undefined && {
      orchestrator: decoded.value.orchestrator === true,
    }),
    ...(decoded.value.automation !== undefined && {
      automation: decoded.value.automation === true,
    }),
    ...(decoded.value.chief !== undefined && { chief: decoded.value.chief === true }),
  };
}

const GithubSkewBody = Schema.Struct({
  enabled: Schema.Boolean,
  parents: PreviousBuildParents,
  web: Schema.optional(Schema.Boolean),
  orchestrator: Schema.optional(Schema.Boolean),
  automation: Schema.optional(Schema.Boolean),
  chief: Schema.optional(Schema.Boolean),
});

function githubSkewBodyAccepts(body: string) {
  return Option.isSome(
    Schema.decodeUnknownOption(Schema.fromJsonString(GithubSkewBody), {
      onExcessProperty: "error",
    })(body),
  );
}

function githubSkewWrite(
  enabled: boolean,
  parents: readonly string[] | undefined,
  kinds: { web?: boolean; orchestrator?: boolean; automation?: boolean; chief?: boolean },
): SessionObjectsSetting {
  return {
    enabled: enabled === true,
    ...(parents !== undefined && { parents }),
    ...(kinds.web !== undefined && { web: kinds.web === true }),
    ...(kinds.orchestrator !== undefined && { orchestrator: kinds.orchestrator === true }),
    ...(kinds.automation !== undefined && { automation: kinds.automation === true }),
    ...(kinds.chief !== undefined && { chief: kinds.chief === true }),
  };
}

const URL_ID = "8c8f2f0a-3c1b-4a5e-9f0d-2d4a6b7c8e9f";
const CONVERSATION_ID = "42";

beforeEach(signIn);

beforeEach(abortAllDurableObjects);

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

describe("per-kind switches on the settings route", () => {
  it("round-trips each switch and stores exactly what the PUT sent", async () => {
    expect(await (await put({ enabled: false, orchestrator: true })).json()).toEqual({
      enabled: false,
      orchestrator: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: false, orchestrator: true });
    expect(await readRaw()).toEqual({ enabled: false, orchestrator: true });

    expect(await (await put({ enabled: true, web: true, orchestrator: true })).json()).toEqual({
      enabled: true,
      web: true,
      orchestrator: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: true, orchestrator: true });
    expect(await readRaw()).toEqual({ enabled: true, web: true, orchestrator: true });

    expect(await (await put({ enabled: false, automation: true })).json()).toEqual({
      enabled: false,
      automation: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: false, automation: true });
    expect(await readRaw()).toEqual({ enabled: false, automation: true });

    expect(
      await (await put({ enabled: true, web: true, orchestrator: true, automation: true })).json(),
    ).toEqual({ enabled: true, web: true, orchestrator: true, automation: true });
    expect(await (await get()).json()).toEqual({
      enabled: true,
      web: true,
      orchestrator: true,
      automation: true,
    });
    expect(await readRaw()).toEqual({
      enabled: true,
      web: true,
      orchestrator: true,
      automation: true,
    });

    expect(await (await put({ enabled: false, chief: true })).json()).toEqual({
      enabled: false,
      chief: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: false, chief: true });
    expect(await readRaw()).toEqual({ enabled: false, chief: true });

    expect(await (await put({ enabled: false, github: true })).json()).toEqual({
      enabled: false,
      github: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: false, github: true });
    expect(await readRaw()).toEqual({ enabled: false, github: true });

    expect(
      await (
        await put({
          enabled: true,
          web: true,
          orchestrator: true,
          automation: true,
          chief: true,
          github: true,
        })
      ).json(),
    ).toEqual({
      enabled: true,
      web: true,
      orchestrator: true,
      automation: true,
      chief: true,
      github: true,
    });
    expect(await readRaw()).toEqual({
      enabled: true,
      web: true,
      orchestrator: true,
      automation: true,
      chief: true,
      github: true,
    });

    expect(await (await put({ enabled: true, web: false })).json()).toEqual({
      enabled: true,
      web: false,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: false });
    expect(await readRaw()).toEqual({ enabled: true, web: false });

    expect((await put({ enabled: true, web: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, web: null })).status).toBe(400);
    expect((await put({ enabled: true, orchestrator: 1 })).status).toBe(400);
    expect((await put({ enabled: true, automation: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, automation: 1 })).status).toBe(400);
    expect((await put({ enabled: true, chief: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, chief: null })).status).toBe(400);
    expect((await put({ enabled: true, github: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, github: 1 })).status).toBe(400);
    expect((await put({ enabled: true, web: true, extra: true })).status).toBe(400);

    expect(await readRaw()).toEqual({ enabled: true, web: false });
  });

  it("clears an omitted switch, the rule an omitted parents list already follows", async () => {
    expect(
      await (
        await put({
          enabled: true,
          parents: [CONVERSATION_ID],
          web: true,
          orchestrator: true,
          automation: true,
          chief: true,
        })
      ).json(),
    ).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      automation: true,
      chief: true,
    });
    expect(await readRaw()).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      automation: true,
      chief: true,
    });

    expect(await (await put({ enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await get()).json()).toEqual({ enabled: true });
    expect(await readRaw()).toEqual({ enabled: true });

    await put({ enabled: true, web: true, orchestrator: true });
    expect(await (await put({ enabled: true, orchestrator: true })).json()).toEqual({
      enabled: true,
      orchestrator: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, orchestrator: true });
    expect(await (await get()).json()).toEqual({ enabled: true, orchestrator: true });

    await put({ enabled: true, web: true, orchestrator: true, automation: true });
    expect(await (await put({ enabled: true, automation: true })).json()).toEqual({
      enabled: true,
      automation: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, automation: true });

    await put({ enabled: true, web: true, chief: true });
    expect(await (await put({ enabled: true, web: true })).json()).toEqual({
      enabled: true,
      web: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, web: true });

    await put({ enabled: true, web: true, github: true });
    expect(await (await put({ enabled: true, web: true, github: true })).json()).toEqual({
      enabled: true,
      web: true,
      github: true,
    });
    expect(await (await put({ enabled: true, web: true })).json()).toEqual({
      enabled: true,
      web: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, web: true });
    expect(sessionObjectKindEnabled(await readSetting(), "github")).toBe(false);
  });
});

describe("compatibility of the stored value", () => {
  it("reads a value stored today exactly as the previous build does, with both switches off", async () => {
    expect(await readSetting()).toEqual({ enabled: false });

    const legacy: { label: string; stored: StoredValue; expected: SessionObjectsSetting }[] = [
      { label: "a legacy boolean, on", stored: true, expected: { enabled: true } },
      { label: "a legacy boolean, off", stored: false, expected: { enabled: false } },
      { label: "today's shape", stored: { enabled: true }, expected: { enabled: true } },
      {
        label: "an allowlist",
        stored: { enabled: true, parents: [URL_ID, CONVERSATION_ID] },
        expected: { enabled: true, parents: [URL_ID, CONVERSATION_ID] },
      },
      {
        label: "an empty allowlist",
        stored: { enabled: true, parents: [] },
        expected: { enabled: true, parents: [] },
      },

      {
        label: "a malformed allowlist",
        stored: { enabled: true, parents: URL_ID },
        expected: { enabled: false },
      },
      {
        label: "an allowlist entry that is not a session id",
        stored: { enabled: true, parents: ["not-a-session"] },
        expected: { enabled: false },
      },
    ];

    for (const { label, stored: value, expected } of legacy) {
      await store(value);

      const setting = await readSetting();

      expect(setting, label).toEqual(expected);
      expect(setting, label).toEqual(await previousBuildSetting(value));
      expect(sessionObjectKindEnabled(setting, "web"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "orchestrator"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "automation"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "chief"), label).toBe(false);
    }

    const beforeTheSwitch = {
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
    };

    await store(beforeTheSwitch);

    expect(await readSetting()).toEqual(beforeTheSwitch);
    expect(await baseBuildSetting(beforeTheSwitch)).toEqual(beforeTheSwitch);
    expect(sessionObjectKindEnabled(await readSetting(), "automation")).toBe(false);
  });

  it("is read by the base and the previous build as the setting each knew, workers included", async () => {
    const withSwitches = {
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
      automation: true,
    };

    expect(await baseBuildSetting(withSwitches)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
    });

    expect(await baseBuildSetting({ enabled: false, automation: true })).toEqual({
      enabled: false,
    });
    expect(await baseBuildSetting({ enabled: true, web: true, automation: false })).toEqual({
      enabled: true,
      web: true,
    });

    expect(await previousBuildSetting(withSwitches)).toEqual({
      enabled: true,
      parents: [URL_ID],
    });
    expect(await previousBuildSetting({ enabled: false, orchestrator: true })).toEqual({
      enabled: false,
    });
    expect(await previousBuildSetting({ enabled: false, automation: true })).toEqual({
      enabled: false,
    });

    expect(await chiefSkewSetting({ ...withSwitches, chief: true })).toEqual(withSwitches);
    expect(await chiefSkewSetting({ enabled: true, chief: true })).toEqual({ enabled: true });
    expect(await chiefSkewSetting({ enabled: false, web: true, chief: true })).toEqual({
      enabled: false,
      web: true,
    });

    expect(chiefSkewBodyAccepts(JSON.stringify({ enabled: true, web: true, chief: true }))).toBe(
      false,
    );
    expect(chiefSkewBodyAccepts(JSON.stringify({ enabled: true, web: true }))).toBe(true);
    expect(chiefSkewWrite(true, undefined, { web: true })).toEqual({ enabled: true, web: true });

    await store(chiefSkewWrite(true, [URL_ID], { web: true, automation: true }));
    expect(await readSetting()).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: true,
      automation: true,
    });
    expect(sessionObjectKindEnabled(await readSetting(), "chief")).toBe(false);

    expect(await githubSkewSetting({ ...withSwitches, chief: true, github: true })).toEqual({
      ...withSwitches,
      chief: true,
    });
    expect(await githubSkewSetting({ enabled: false, github: true })).toEqual({ enabled: false });

    expect(githubSkewBodyAccepts(JSON.stringify({ enabled: true, github: true }))).toBe(false);
    expect(githubSkewBodyAccepts(JSON.stringify({ enabled: true, web: true }))).toBe(true);

    await store(githubSkewWrite(true, [URL_ID], { web: true, chief: true }));

    expect(await readSetting()).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: true,
      chief: true,
    });
    expect(sessionObjectKindEnabled(await readSetting(), "github")).toBe(false);

    await store(withSwitches);
    expect(await readSetting()).toEqual(withSwitches);
    expect(await readRaw()).toEqual(withSwitches);

    await store({ enabled: true, web: true, aFieldFromALaterBuild: "x" });
    expect(await readSetting()).toEqual({ enabled: true, web: true });
  });

  it("reads a kind switch of the wrong type as off, never turning workers off", async () => {
    const malformed: MalformedSwitchValue = {
      enabled: true,
      parents: [URL_ID],
      web: "yes",
      orchestrator: 1,
      automation: 1,
      chief: "yes",
      github: "yes",
    };

    await store(malformed);

    expect(await readSetting()).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
      automation: false,
      chief: false,
      github: false,
    });

    expect(await baseBuildSetting(malformed)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
    });
    expect(await previousBuildSetting(malformed)).toEqual({ enabled: true, parents: [URL_ID] });

    expect(await chiefSkewSetting(malformed)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
      automation: false,
    });
    expect(await githubSkewSetting(malformed)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
      automation: false,
      chief: false,
    });

    expect((await put({ enabled: true, web: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, orchestrator: 1 })).status).toBe(400);
    expect((await put({ enabled: true, automation: "true" })).status).toBe(400);
    expect((await put({ enabled: true, chief: "true" })).status).toBe(400);
    expect((await put({ enabled: true, github: "true" })).status).toBe(400);

    expect(await readRaw()).toEqual(malformed);
  });
});

describe("the setting's cost on owner", () => {
  it("reads storage at most once per instance, never writes on a read and keeps the stored value", async () => {
    await store({ enabled: true, web: true, automation: true });

    const spy = await runInDurableObject(owner(), (_, state) => ({
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
    }));

    spy.get.mockClear();
    spy.put.mockClear();

    const reads = () =>
      spy.get.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    const settingWrites = () =>
      spy.put.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);

    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);
    expect(settingWrites()).toBe(0);

    expect(await (await put({ enabled: true, web: true, automation: true })).json()).toEqual({
      enabled: true,
      web: true,
      automation: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);

    await spy.get.mockRestore();
    await spy.put.mockRestore();
    expect(await readRaw()).toEqual({ enabled: true, web: true, automation: true });
  });
});

describe("sessionObjectKindEnabled", () => {
  it("reads only its own kind's switch, and enabled never gates it", () => {
    expect(sessionObjectKindEnabled({ enabled: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "automation")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, web: false }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, automation: false }, "automation")).toBe(
      false,
    );

    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "web")).toBe(true);
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "automation")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, orchestrator: true }, "orchestrator")).toBe(
      true,
    );
    expect(sessionObjectKindEnabled({ enabled: false, orchestrator: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, orchestrator: true }, "automation")).toBe(
      false,
    );
    expect(sessionObjectKindEnabled({ enabled: false, automation: true }, "automation")).toBe(true);
    expect(sessionObjectKindEnabled({ enabled: false, automation: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, automation: true }, "orchestrator")).toBe(
      false,
    );
    expect(
      sessionObjectKindEnabled({ enabled: true, web: true, orchestrator: true }, "orchestrator"),
    ).toBe(true);
    expect(
      sessionObjectKindEnabled(
        { enabled: true, web: true, orchestrator: true, automation: true },
        "automation",
      ),
    ).toBe(true);

    expect(sessionObjectKindEnabled({ enabled: true }, "chief")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, chief: false }, "chief")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "chief")).toBe(true);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "automation")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "chief")).toBe(false);
  });
});

describe("the automation switch", () => {
  it("moves no start and writes no record: a web start is hosted exactly as with it off", async () => {
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put("credential:openai", {
        type: "oauth",
        access,
        refresh: "test-refresh",
        expires: Date.now() + 30 * 86_400_000,
      }),
    );

    expect(await (await put({ enabled: true, automation: true })).json()).toEqual({
      enabled: true,
      automation: true,
    });

    const created = await owner().createSession({});

    if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

    expect(await readKey<SessionDirRecord>(sessionDirKey(created.id))).toMatchObject({
      home: "owner",
      kind: "web",
    });

    expect(await keysWithPrefix(SESSION_ORIGIN_PREFIX)).toEqual([]);
    expect(await keysWithPrefix("home:")).toEqual([]);

    expect(await owner().createWebSession({ model: "gpt-6-luna" })).toEqual({
      error: "A web session cannot be started in its own object: that switch is off.",
    });
    expect(await owner().createWebSession({ model: "gpt-6-luna", orchestrator: true })).toEqual({
      error: "An orchestrator cannot be started in its own object: that switch is off.",
    });

    expect(await readRaw()).toEqual({ enabled: true, automation: true });
  });
});

describe("the chief switch", () => {
  it("moves the chief's creation: a new chief lives in an object of its own, in one claim put", async () => {
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put("credential:openai", {
        type: "oauth",
        access,
        refresh: "test-refresh",
        expires: Date.now() + 30 * 86_400_000,
      }),
    );

    expect(await (await put({ enabled: true, chief: true })).json()).toEqual({
      enabled: true,
      chief: true,
    });

    const listed = await SELF.fetch("https://worker/api/sessions", { headers });

    expect(listed.status).toBe(200);

    const record = await readKey<{ session: string; conversation?: number }>(CHIEF_KEY);

    if (record === undefined) throw new Error("no chief was created");

    expect(record.conversation).toBeUndefined();
    expect(record.session).toHaveLength(16);

    const id = asPublicId(record.session);

    expect(await readKey(`home:${id}`)).toBe(`session-${id}`);
    expect(await readKey(`session-origin:${id}`)).toMatchObject({ kind: "web" });
    expect(await keysWithPrefix("create-open:")).toEqual([]);

    await expect
      .poll(async () => await readKey<SessionDirRecord>(sessionDirKey(id)), { timeout: 20_000 })
      .toMatchObject({ home: `session-${id}` });

    await expect
      .poll(async () => (await owner().sessions()).find((row) => row.id === id), {
        timeout: 20_000,
      })
      .toMatchObject({ chief: true, title: "Dolly" });

    expect(await readRaw()).toEqual({ enabled: true, chief: true });
  }, 60_000);
});
