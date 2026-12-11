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
import { headers, signIn } from "./session";

/**
 * The per-kind switches on `settings:session-objects` (`web`, `orchestrator`, `chief`): additive
 * and inert, so these tests are about the shape, not a decision.
 *
 * Real Durable Objects and real storage throughout: the route tests go through `SELF` into the
 * built Worker, the decode tests seed the key `owner` really reads, and the cost proof spies on
 * `owner`'s own storage instance (the style test/session-creation.test.ts uses). The one copy is
 * `mainSetting`, `mainWrite` and `mainBodyAccepts` are main's whole reading and writing of the key
 * (4cefa53: `{ enabled, parents, web, orchestrator }`), kept here so both compatibility directions
 * are measured against the build a deploy or a rollback can still be running, rather than assumed.
 */

const owner = () => env.AGENT.getByName("owner");

/** A shape this build already reads as off: `parents` is not a list of session ids. */
type MalformedStoredValue = { enabled: boolean; parents: string };

/** A value a later build might write with a switch of the wrong type: this build reads it as off. */
type MalformedSwitchValue = {
  enabled: boolean;
  parents?: readonly string[];
  web: string;
  orchestrator: number;
  chief: string;
};

/** A value a later build might write: a field this build does not know, which decoding ignores. */
type LaterBuildValue = SessionObjectsSetting & { aFieldFromALaterBuild: string };

/**
 * A value `settings:session-objects` may hold, decoded or not: what a build older or newer than
 * this one wrote, including the shapes this build must read as off.
 */
type StoredValue =
  | boolean
  | SessionObjectsSetting
  | MalformedStoredValue
  | MalformedSwitchValue
  | LaterBuildValue;

/** A PUT body this test sends: deliberately loose, so it can send values the route must refuse. */
type SessionObjectsBody = {
  enabled: boolean | string;
  parents?: unknown;
  web?: unknown;
  orchestrator?: unknown;
  chief?: unknown;
  extra?: unknown;
};

const url = "https://worker/api/settings/session-objects";
const get = () => SELF.fetch(url, { headers });

const put = (body: SessionObjectsBody) =>
  SELF.fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });

/** The stored value, read straight out of `owner`'s key-value storage. */
function readRaw() {
  return runInDurableObject(owner(), (_, state) => state.storage.get<unknown>(SESSION_OBJECTS_KEY));
}

/** Seed the key directly, as a build older or newer than this one would have written it. */
function store(value: StoredValue) {
  return runInDurableObject(owner(), (_, state) => state.storage.put(SESSION_OBJECTS_KEY, value));
}

/** The production decode, reading real Durable Object storage. */
function readSetting() {
  return runInDurableObject(owner(), (_, state) => storedSessionObjects(state.storage));
}

/** The key one `get`/`put` call names: the spies below only see calls naming a single key. */
function singleKey(call: readonly unknown[]): string {
  return String(call[0]);
}

/**
 * `storedSessionObjects` exactly as main (4cefa53) has it: the decoder an `owner` still on the
 * previous build runs, for the minutes a deploy or a rollback leaves one serving. Main's stored
 * setting is `{ enabled, parents, web, orchestrator }` already, so it reads its own switches and
 * only this pull request's `chief` is a field it does not know. `ParentId` is copied too, with its
 * real validation, because it is what makes main read an allowlist with an entry that is not a
 * session id as off; a plain-string copy would accept a list main refuses and overstate the
 * compatibility.
 */
const MainParentId = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.makeFilter((id) => parsePublicId(id) !== undefined || isLocalConversationId(id)),
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((id: string) => id.toLowerCase()),
    encode: SchemaGetter.transform((id: string) => id),
  }),
);

/** Main's lenient stored switch: whatever a build wrote, read with `=== true`. */
const MainStoredSwitch = Schema.optional(Schema.Unknown);

const MainStoredSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Schema.optional(
    Schema.Array(MainParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
  ),
  web: MainStoredSwitch,
  orchestrator: MainStoredSwitch,
});

/** Main's PUT body: the stored shape with a strict boolean in each kind switch it knows. */
const MainSettingBody = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Schema.optional(
    Schema.Array(MainParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
  ),
  web: Schema.optional(Schema.Boolean),
  orchestrator: Schema.optional(Schema.Boolean),
});

async function mainSetting(stored: StoredValue): Promise<SessionObjectsSetting> {
  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(MainStoredSetting)(stored);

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

/**
 * Main's `setSessionObjects`, shape only: the whole value as main builds it from the switches it
 * knows, so a kind switch main does not know is never written and a value stored by an `owner` on
 * the previous build has no `chief` in it. It does not copy main's `sessionObjectParents`
 * canonicalisation or its refusal of a bad list — the callers below pass the list the route already
 * canonicalised, which is all this test asks the writer about.
 */
function mainWrite(
  enabled: boolean,
  parents: readonly string[] | undefined,
  kinds: { web?: boolean; orchestrator?: boolean },
): SessionObjectsSetting {
  return {
    enabled: enabled === true,
    ...(parents !== undefined && { parents }),
    ...(kinds.web !== undefined && { web: kinds.web === true }),
    ...(kinds.orchestrator !== undefined && { orchestrator: kinds.orchestrator === true }),
  };
}

/**
 * Whether main's PUT route accepts a body: it parses the request's JSON and decodes it with
 * `onExcessProperty: "error"`, so a body carrying `chief` is a 400 there rather than being stripped
 * into a setting nobody asked for.
 */
function mainBodyAccepts(body: string) {
  return Option.isSome(
    Schema.decodeUnknownOption(Schema.fromJsonString(MainSettingBody), {
      onExcessProperty: "error",
    })(body),
  );
}

/** A stored URL id and a stored conversation id, as an allowlist carries them. */
const URL_ID = "8c8f2f0a-3c1b-4a5e-9f0d-2d4a6b7c8e9f";
const CONVERSATION_ID = "42";

beforeEach(signIn);

// A fresh instance per test, so the setting's per-instance cache always starts empty: the tests
// that seed the key directly must not read an answer another test cached.
beforeEach(abortAllDurableObjects);

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

describe("per-kind switches on the settings route", () => {
  it("round-trips each switch and stores exactly what the PUT sent", async () => {
    // An orchestrator switch on with the web switch absent is a valid stored value: they are
    // separate switches, not one hierarchy.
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

    // The chief switch is one more of them, and round-trips on its own as well: the chief of staff
    // is a kind of its own, not a flag on a web session.
    expect(await (await put({ enabled: false, chief: true })).json()).toEqual({
      enabled: false,
      chief: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: false, chief: true });
    expect(await readRaw()).toEqual({ enabled: false, chief: true });

    // An explicit false is stored as given, as an explicit empty allowlist already is: it and an
    // absent field both mean off.
    expect(await (await put({ enabled: true, web: false })).json()).toEqual({
      enabled: true,
      web: false,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: false });
    expect(await readRaw()).toEqual({ enabled: true, web: false });

    // A switch is a boolean: a string, null, a number or a misspelt key is a 400, and an unknown
    // key stays refused rather than stripped into a setting nobody asked for.
    expect((await put({ enabled: true, web: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, web: null })).status).toBe(400);
    expect((await put({ enabled: true, orchestrator: 1 })).status).toBe(400);
    expect((await put({ enabled: true, chief: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, chief: null })).status).toBe(400);
    expect((await put({ enabled: true, web: true, extra: true })).status).toBe(400);
    // A refused body changes nothing.
    expect(await readRaw()).toEqual({ enabled: true, web: false });
  });

  it("clears an omitted switch, the rule an omitted parents list already follows", async () => {
    // Today a PUT replaces the whole value: omitting `parents` lifts a stored limit (api.test.ts).
    // The new switches follow the same rule, so a PUT that omits `web` clears a stored web switch.
    expect(
      await (
        await put({
          enabled: true,
          parents: [CONVERSATION_ID],
          web: true,
          orchestrator: true,
          chief: true,
        })
      ).json(),
    ).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      chief: true,
    });
    expect(await readRaw()).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      chief: true,
    });

    expect(await (await put({ enabled: true })).json()).toEqual({ enabled: true });
    expect(await (await get()).json()).toEqual({ enabled: true });
    expect(await readRaw()).toEqual({ enabled: true });

    // Each switch is cleared on its own: a PUT that keeps orchestrator and omits web clears only
    // web.
    await put({ enabled: true, web: true, orchestrator: true });
    expect(await (await put({ enabled: true, orchestrator: true })).json()).toEqual({
      enabled: true,
      orchestrator: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, orchestrator: true });
    expect(await (await get()).json()).toEqual({ enabled: true, orchestrator: true });
  });
});

describe("compatibility of the stored value", () => {
  it("reads a value stored today exactly as main does, with every switch off", async () => {
    // No stored value at all: the default is unchanged.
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
      // A shape this build already read as off still reads as off, not as a half-decoded setting.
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
      expect(setting, label).toEqual(await mainSetting(value));
      expect(sessionObjectKindEnabled(setting, "web"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "orchestrator"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "chief"), label).toBe(false);
    }
  });

  it("is read and written by main as the setting it knew, its own switches kept", async () => {
    // A value this pull request can store, read by the decoder an owner still on main runs: main
    // already reads `web` and `orchestrator`, and only `chief` is a field it does not know, which it
    // drops rather than letting it turn a valid setting into "off".
    const withSwitches = {
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
      chief: true,
    };

    expect(await mainSetting(withSwitches)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
    });
    expect(await mainSetting({ enabled: false, orchestrator: true })).toEqual({
      enabled: false,
      orchestrator: true,
    });
    // A value that stores only `chief` reads there as the setting it knew, with no switch on.
    expect(await mainSetting({ enabled: true, chief: true })).toEqual({ enabled: true });

    // Reading rewrites nothing, here or there, so the value stays exactly as it was stored.
    await store(withSwitches);
    expect(await readSetting()).toEqual(withSwitches);
    expect(await readRaw()).toEqual(withSwitches);

    // A rollback is not only a reader: main's route rejects a key it does not know (its body decode
    // is `onExcessProperty: "error"`), so a PUT carrying `chief` is a 400 there. A PUT without it is
    // written by main's own writer, which has no `chief` field to write.
    expect(mainBodyAccepts(JSON.stringify({ enabled: true, web: true, chief: true }))).toBe(false);
    expect(mainBodyAccepts(JSON.stringify({ enabled: true, web: true }))).toBe(true);
    expect(mainWrite(true, undefined, { web: true })).toEqual({ enabled: true, web: true });

    // What that write leaves behind reads here with the chief switch off, whatever an owner on this
    // build stored before it. Nothing reads the switch yet, and a later step must not rely on a
    // write made while an owner on the previous build was serving.
    await store(mainWrite(true, undefined, { web: true }));
    expect(await readSetting()).toEqual({ enabled: true, web: true });
    expect(sessionObjectKindEnabled(await readSetting(), "chief")).toBe(false);

    // Why main tolerates the stored `chief`: decoding ignores a field it does not know (it is how
    // this build reads a later one's field), so an extra property never falls back to off.
    await store({ enabled: true, web: true, aFieldFromALaterBuild: "x" });
    expect(await readSetting()).toEqual({ enabled: true, web: true });
  });

  it("reads a kind switch of the wrong type as off, never turning workers off", async () => {
    const malformed: MalformedSwitchValue = {
      enabled: true,
      parents: [URL_ID],
      web: "yes",
      orchestrator: 1,
      chief: "yes",
    };

    await store(malformed);

    // A field this build knows but cannot trust is off; `enabled` and `parents` are still read, so
    // workers behave as on main, which ignores the field and keeps the same setting.
    expect(await readSetting()).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
      chief: false,
    });
    // Main reads its own switches as off for the same value and drops `chief`: the setting it knew,
    // never the whole value as off.
    expect(await mainSetting(malformed)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
    });

    // The PUT stays strict: a switch of the wrong type is a 400, not a stored "off".
    expect((await put({ enabled: true, web: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, orchestrator: 1 })).status).toBe(400);
    expect((await put({ enabled: true, chief: "yes" })).status).toBe(400);
    // The refused bodies changed nothing.
    expect(await readRaw()).toEqual(malformed);
  });
});

describe("the setting's cost on owner", () => {
  it("reads storage at most once per instance, never writes on a read and keeps the stored value", async () => {
    await store({ enabled: true, web: true });

    const spy = await runInDurableObject(owner(), (_, state) => ({
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
    }));

    // The seed and the object's own construction are before the measurement; clearing both spies
    // keeps the counts to what the requests below do.
    spy.get.mockClear();
    spy.put.mockClear();

    const reads = () =>
      spy.get.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    const settingWrites = () =>
      spy.put.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    expect(await (await get()).json()).toEqual({ enabled: true, web: true });
    expect(reads()).toBe(1);

    // The second request is answered from the per-instance cache: no storage read, no write, no
    // other key read for the setting.
    expect(await (await get()).json()).toEqual({ enabled: true, web: true });
    expect(reads()).toBe(1);
    expect(settingWrites()).toBe(0);

    // The writer updates that cache too, so a write is not followed by a read.
    expect(await (await put({ enabled: true, web: true })).json()).toEqual({
      enabled: true,
      web: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: true });
    expect(reads()).toBe(1);

    // No read rewrote the value; it is byte-for-byte what was seeded.
    await spy.get.mockRestore();
    await spy.put.mockRestore();
    expect(await readRaw()).toEqual({ enabled: true, web: true });
  });
});

describe("sessionObjectKindEnabled", () => {
  it("reads only its own kind's switch, and enabled never gates it", () => {
    // Absent and false are both off.
    expect(sessionObjectKindEnabled({ enabled: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "chief")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, web: false }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, chief: false }, "chief")).toBe(false);

    // Each kind's own switch, independent of the other kind and of the worker switch.
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "web")).toBe(true);
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, orchestrator: true }, "orchestrator")).toBe(
      true,
    );
    expect(sessionObjectKindEnabled({ enabled: false, orchestrator: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "chief")).toBe(true);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, chief: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: false, web: true }, "chief")).toBe(false);
    expect(
      sessionObjectKindEnabled({ enabled: true, web: true, orchestrator: true }, "orchestrator"),
    ).toBe(true);
  });
});
