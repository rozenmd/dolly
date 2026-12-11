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
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { SESSION_ORIGIN_PREFIX } from "../src/session-origin";
import { headers, signIn } from "./session";

/**
 * The per-kind switches on `settings:session-objects` (`web`, `orchestrator`, `automation`):
 * additive and inert in this pull request, so these tests are about the shape, not a decision. The
 * `automation` switch is the one no start reads: it is stored, round-tripped and read back like the
 * other two, and moves nothing.
 *
 * Real Durable Objects and real storage throughout: the route tests go through `SELF` into the
 * built Worker, the decode tests seed the key `owner` really reads, and the cost proof spies on
 * `owner`'s own storage instance (the style test/session-creation.test.ts uses). Two decoders are
 * copied here, so both compatibility directions are measured against the builds that would run
 * rather than assumed: `baseBuildSetting` is this branch's base (5a3340c), the build one deploy
 * behind — the one a rollback runs, which knows `web` and `orchestrator` and not `automation` — and
 * `previousBuildSetting` is main's worker-only decode (1a4012b), for the direction that predates
 * the per-kind switches entirely.
 */

const owner = () => env.AGENT.getByName("owner");

/** A stored OAuth credential, as the composer's start reads one: an unsigned token, no request. */
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A shape this build already reads as off: `parents` is not a list of session ids. */
type MalformedStoredValue = { enabled: boolean; parents: string };

/** A value a later build might write with a switch of the wrong type: this build reads it as off. */
type MalformedSwitchValue = {
  enabled: boolean;
  parents?: readonly string[];
  web: string;
  orchestrator: number;
  automation: number;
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
  automation?: unknown;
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

/** One value in `owner`'s own storage, read directly. */
function readKey<T>(key: string) {
  return runInDurableObject(owner(), (_, state) => state.storage.get<T>(key));
}

/** The keys `owner` holds under one prefix, so a test can say nothing was written. */
function keysWithPrefix(prefix: string) {
  return runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix })).keys(),
  ]);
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
 * `storedSessionObjects` exactly as main (1a4012b) had it: the decoder a build without the per-kind
 * switches runs. `ParentId` is copied too, with its real validation, because it is what makes main
 * read an allowlist with an entry that is not a session id as off; a plain-string copy would accept
 * a list main refuses and overstate the compatibility.
 */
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

/**
 * `storedSessionObjects` exactly as this branch's base (5a3340c, #346) has it: the decoder the build
 * one deploy behind this one runs — the one a rollback would run, and the one an `owner` still
 * rolling over during this deploy runs. It knows `web` and `orchestrator` (a kind switch is whatever
 * a build wrote, read with `=== true`, so a value of the wrong type is that switch off and never the
 * whole setting) and knows nothing of `automation`, which is the field this PR adds.
 *
 * `parents` is the same schema as above: the base's `Parents` is unchanged from it, so a copy that
 * validated differently would measure a decoder nobody runs.
 */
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

    // The automation switch is stored, answered back and read exactly like the other two, and it is
    // read by nothing: storing it starts no run and moves no start anywhere.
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
    expect((await put({ enabled: true, automation: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, automation: 1 })).status).toBe(400);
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
          automation: true,
        })
      ).json(),
    ).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      automation: true,
    });
    expect(await readRaw()).toEqual({
      enabled: true,
      parents: [CONVERSATION_ID],
      web: true,
      orchestrator: true,
      automation: true,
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

    // And the automation switch is cleared on its own too: a PUT that keeps it and omits the other
    // two leaves it exactly as sent.
    await put({ enabled: true, web: true, orchestrator: true, automation: true });
    expect(await (await put({ enabled: true, automation: true })).json()).toEqual({
      enabled: true,
      automation: true,
    });
    expect(await readRaw()).toEqual({ enabled: true, automation: true });
  });
});

describe("compatibility of the stored value", () => {
  it("reads a value stored today exactly as the previous build does, with both switches off", async () => {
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
      expect(setting, label).toEqual(await previousBuildSetting(value));
      expect(sessionObjectKindEnabled(setting, "web"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "orchestrator"), label).toBe(false);
      expect(sessionObjectKindEnabled(setting, "automation"), label).toBe(false);
    }

    // The shape an `owner` built before the automation switch existed stores, read by this build:
    // the field is simply absent, so that switch is off, and every field the value does carry reads
    // exactly as stored — an older shape, never a malformed one.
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
    // A value this pull request can store, read by the decoder the build one deploy behind runs (the
    // base, 5a3340c) and by the older worker-only one: `automation` is a field neither knows, and an
    // unknown field must not turn a valid setting into "off", nor drop a switch the base does know.
    const withSwitches = {
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
      automation: true,
    };

    // The base keeps the two switches it has and drops only the field this PR adds. Asserting the
    // whole value is what makes this a real check: a copy that lost `web`/`orchestrator` (as the
    // worker-only decoder below does) would pass a shape-only comparison.
    expect(await baseBuildSetting(withSwitches)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: true,
      orchestrator: true,
    });
    // The rolling-deploy case this change is built for: an `owner` still running the base reads a
    // value carrying `automation` alone as the setting it knew. Nothing falls back to off, so no
    // worker spawn changes behaviour for the minutes a deploy overlaps.
    expect(await baseBuildSetting({ enabled: false, automation: true })).toEqual({
      enabled: false,
    });
    expect(await baseBuildSetting({ enabled: true, web: true, automation: false })).toEqual({
      enabled: true,
      web: true,
    });

    // The older decoder, for the direction that predates the per-kind switches entirely.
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

    // The same value read here, and left exactly as stored by both reads: a read rewrites nothing.
    await store(withSwitches);
    expect(await readSetting()).toEqual(withSwitches);
    expect(await readRaw()).toEqual(withSwitches);

    // Why the previous build tolerates it: decoding ignores a field it does not know (it is how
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
      automation: 1,
    };

    await store(malformed);

    // A field this build knows but cannot trust is off; `enabled` and `parents` are still read, so
    // workers behave as on main, which ignores the field and keeps the same setting.
    expect(await readSetting()).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
      automation: false,
    });
    // The base reads the two switches it knows as off — a value it cannot trust is that switch off,
    // never the whole setting — and ignores the field it does not know. Same for the older decoder
    // above.
    expect(await baseBuildSetting(malformed)).toEqual({
      enabled: true,
      parents: [URL_ID],
      web: false,
      orchestrator: false,
    });
    expect(await previousBuildSetting(malformed)).toEqual({ enabled: true, parents: [URL_ID] });

    // The PUT stays strict: a switch of the wrong type is a 400, not a stored "off".
    expect((await put({ enabled: true, web: "yes" })).status).toBe(400);
    expect((await put({ enabled: true, orchestrator: 1 })).status).toBe(400);
    expect((await put({ enabled: true, automation: "true" })).status).toBe(400);
    // The refused bodies changed nothing.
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

    // The seed and the object's own construction are before the measurement; clearing both spies
    // keeps the counts to what the requests below do.
    spy.get.mockClear();
    spy.put.mockClear();

    const reads = () =>
      spy.get.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    const settingWrites = () =>
      spy.put.mock.calls.filter((call) => singleKey(call) === SESSION_OBJECTS_KEY).length;

    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);

    // The second request is answered from the per-instance cache: no storage read, no write, no
    // other key read for the setting.
    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);
    expect(settingWrites()).toBe(0);

    // The writer updates that cache too, so a write is not followed by a read.
    expect(await (await put({ enabled: true, web: true, automation: true })).json()).toEqual({
      enabled: true,
      web: true,
      automation: true,
    });
    expect(await (await get()).json()).toEqual({ enabled: true, web: true, automation: true });
    expect(reads()).toBe(1);

    // No read rewrote the value; it is byte-for-byte what was seeded.
    await spy.get.mockRestore();
    await spy.put.mockRestore();
    expect(await readRaw()).toEqual({ enabled: true, web: true, automation: true });
  });
});

describe("sessionObjectKindEnabled", () => {
  it("reads only its own kind's switch, and enabled never gates it", () => {
    // Absent and false are both off.
    expect(sessionObjectKindEnabled({ enabled: true }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "orchestrator")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true }, "automation")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, web: false }, "web")).toBe(false);
    expect(sessionObjectKindEnabled({ enabled: true, automation: false }, "automation")).toBe(
      false,
    );

    // Each kind's own switch, independent of the other kind and of the worker switch.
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
  });
});

describe("the automation switch", () => {
  it("moves no start and writes no record: a web start is hosted exactly as with it off", async () => {
    // A stored credential, so the composer's start resolves the model it would use on a connected
    // account. No request is made and no model is called: the start below only creates a session.
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put("credential:openai", {
        type: "oauth",
        access,
        refresh: "test-refresh",
        expires: Date.now() + 30 * 86_400_000,
      }),
    );

    // The switch on, written the way the settings route writes it. Nothing in a start reads it, so
    // these are the two starts that could have moved and did not.
    expect(await (await put({ enabled: true, automation: true })).json()).toEqual({
      enabled: true,
      automation: true,
    });

    // The web app's composer, through the creator it really calls: the switch that decides a plain
    // start's home is `web`, which is off, so the session is hosted here and its directory record
    // says so — the record it has always had.
    const created = await owner().createSession({});

    if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

    expect(await readKey<SessionDirRecord>(sessionDirKey(created.id))).toMatchObject({
      home: "owner",
      kind: "web",
    });

    // And nothing of the new kind: no origin record, and no home in an object of its own. The switch
    // is vocabulary until the change that reads it exists.
    expect(await keysWithPrefix(SESSION_ORIGIN_PREFIX)).toEqual([]);
    expect(await keysWithPrefix("home:")).toEqual([]);

    // The creator whose kinds this switch is not still refuses, for a plain start and for an
    // orchestrator, in its own words: `automation` gates neither.
    expect(await owner().createWebSession({ model: "gpt-6-luna" })).toEqual({
      error: "A web session cannot be started in its own object: that switch is off.",
    });
    expect(await owner().createWebSession({ model: "gpt-6-luna", orchestrator: true })).toEqual({
      error: "An orchestrator cannot be started in its own object: that switch is off.",
    });

    // The stored value is exactly what the PUT sent: turning the switch on rewrote the setting and
    // nothing else.
    expect(await readRaw()).toEqual({ enabled: true, automation: true });
  });
});
