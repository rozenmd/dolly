import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

/**
 * The caller identity of a call between Durable Objects, checked as source text.
 *
 * Durable Object RPC carries no caller identity: `owner` cannot see which object called it. The
 * rule is that the value saying "which session is calling" comes from the calling object's own
 * stored identity (`this.adopted.publicId`, `this.callerName()`), never from tool input or any
 * value a model can choose. test/session-identity.test.ts proves it by running the real objects;
 * this file is the cheap static complement CI's `node` suite runs on every push, so a call site
 * added in a form no test drives still fails here.
 *
 * Limits, deliberately: it reads text, not types. It sees only calls written as
 * `getByName("owner").<method>(...)` or through the `owner()` stub helper in `remoteOwnerServices`
 * (`owner().ownerMcp(...)`), and nothing else: a stub held in another variable is invisible to it.
 * It recognises the first argument only, so a caller identity passed as a field of an object
 * literal (`childReport`, `pullOwned`, `selfQueryFor`) is out of reach, and it follows a local
 * variable one level deep, by name anywhere earlier in the file rather than inside the enclosing
 * function. Each of those is a hole a reviewer has to look at, not a proof.
 */
const AGENT = new URL("../src/agent.ts", import.meta.url);

/**
 * The `owner`-side RPCs whose FIRST positional argument is the caller's identity, and what the
 * argument is for. The method list is the one test/session-identity.test.ts's typed inventory
 * marks `argument: 0`; a method added here must be added there too, and the runtime test is what
 * catches a call site whose argument came from a tool input.
 */
const CALLER_FIRST_ARGUMENT = {
  ownerAutomations: "the session the automations tool acts for",
  ownerMcp: "the session whose MCP servers are being read",
  ownerMcpRefresh: "the session whose MCP grant is being refreshed",
  ownerRowOrigin: "the session whose sidebar row origin is being read",
  ownerRowPull: "the session whose pull request claim is being checked",
  ownsChild: "the claimed parent of a relayed child call",
  recordsChild: "the session asking whether its parent's registry holds it",
  remoteChildDeliver: "the claimed parent of a relayed delivery",
  remoteChildStatus: "the claimed parent of a relayed status read",
  remoteChildStop: "the claimed parent of a relayed stop",
};

/** The expressions that are a calling object's own stored identity, and nothing else. */
const OWN_IDENTITY = [
  /^this\.callerName\(\)$/,
  /^this\.adopted\.publicId$/,
  /^this\.adopted\?\.publicId$/,
  /^adopted\.publicId$/,
  /^adopted\?\.publicId$/,
];

/**
 * Every `getByName("owner").<method>(` call in `source`, with its first argument as written, and
 * the same through the `owner()` stub helper `remoteOwnerServices` binds (`owner().ownerMcp(...)`)
 * — the seam is where a caller id would be handed over, so leaving it out would miss the point.
 */
function ownerCalls(source) {
  const calls = [];
  const call = /(?:getByName\("owner"\)|owner\(\))\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;

  for (const match of source.matchAll(call)) {
    const open = match.index + match[0].length - 1;

    calls.push({ method: match[1], argument: firstArgument(source, open) });
  }

  return calls;
}

/** The text of the argument that starts at `open`'s paren, up to the comma or paren closing it. */
function firstArgument(source, open) {
  let depth = 0;
  let quote;

  for (let index = open + 1; index < source.length; index += 1) {
    const character = source[index];

    if (quote !== undefined) {
      if (character === "\\") index += 1;
      else if (character === quote) quote = undefined;

      continue;
    }

    if (character === '"' || character === "'" || character === "`") {
      quote = character;

      continue;
    }

    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      if (depth === 0) return source.slice(open + 1, index).trim();

      depth -= 1;
    } else if (character === "," && depth === 0) return source.slice(open + 1, index).trim();
  }

  throw new Error(`an unbalanced getByName("owner") call in src/agent.ts at ${open}`);
}

/** The names assigned a calling object's own identity somewhere in `source`. */
function identityNames(source) {
  const names = new Set();

  for (const match of source.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g)) {
    const value = match[2].trim();

    if (OWN_IDENTITY.some((allowed) => allowed.test(value))) names.add(match[1]);
  }

  return names;
}

test("a session object names itself to owner, never a caller", async () => {
  const source = await readFile(AGENT, "utf8");
  const calls = ownerCalls(source);
  const names = identityNames(source);

  // The scan has to be reading the real file: an empty match list would pass every assertion below.
  assert.ok(calls.length >= 10, `only ${calls.length} getByName("owner") calls found in agent.ts`);

  const seen = new Set();

  for (const { method, argument } of calls) {
    if (!Object.hasOwn(CALLER_FIRST_ARGUMENT, method)) continue;

    seen.add(method);

    const own =
      OWN_IDENTITY.some((allowed) => allowed.test(argument)) ||
      // One level of local: `const own = this.adopted?.publicId` then `ownsChild(own, ...)`.
      (/^[A-Za-z_$][\w$]*$/.test(argument) && names.has(argument));

    assert.ok(
      own,
      `${method} is called with ${JSON.stringify(argument)} as its caller identity, which is not the object's own record (${CALLER_FIRST_ARGUMENT[method]})`,
    );
  }

  // The list keeps itself honest: a renamed or removed RPC fails here rather than silently
  // checking nothing.
  assert.deepEqual([...seen].sort(), Object.keys(CALLER_FIRST_ARGUMENT).sort());
});
