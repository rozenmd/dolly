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
 * this file is the cheap static complement CI's `node` suite runs on every push.
 *
 * What it proves, exactly: every `getByName("owner")` call in src/agent.ts belongs to one of the
 * two lists below — a new one fails until someone says where its caller identity sits — and every
 * call in the first list passes an expression that is the calling object's own adoption record
 * (`this.callerName()`, `this.adopted.publicId`, `adopted.publicId` with `adopted` bound from
 * `this.adopted` in the same member, or a local bound from one of those in the same member). It
 * does not prove a call is safe, only that the argument is written from the object's own record.
 *
 * Limits, deliberately: it reads text, not types. It sees calls written as
 * `getByName("owner").<method>(...)` or through the `owner()` stub helper in `remoteOwnerServices`
 * (`owner().ownerMcp(...)`) — a stub held in another variable (`const owner = ...getByName("owner")`)
 * is invisible to it, which is why `ownerPapercut`'s sites are not in either list. It reads the
 * first argument only, so the calls that carry the caller in a field of their object argument
 * (`childReport`, `pullOwned`, `selfQueryFor`, `sessionFacts`, `childRunFailed`,
 * `createChildForSessionObject`) are classified here as "not this file's to read" and left to the
 * runtime test. "The same member" is a text approximation: a member starts on a line indented two
 * spaces that declares a method or property, so a binding hidden inside a nested block of the same
 * member still counts. Each of those is a hole a reviewer has to look at, not a proof.
 *
 * The other direction is not this file's subject, and the scan cannot see it: `owner` → session
 * calls (`githubDeliver`, `githubDeliveryLive`, `registerWaiter`, `slackDeliver`, and
 * `githubWaitForReview`, which `owner` sends to the predecessor review's object) name a session
 * object's receiver (`getByName(sessionObjectName(publicId))`), so none of them is in either list —
 * adding one fails the "a method listed below is no longer called" check, which is what keeps the
 * lists honest.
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
  ownerPullAuthority: "the session asking whether it may change a child's draft state",
  ownerSlackReply: "the session posting in a Slack thread, granted only for the chief of staff",
  ownerSlackWorking: "the session setting a Slack reaction, granted only for the chief of staff",
  ownerSlackPrepare: "the session naming a Slack sender and its images",
  ownerSlackEnabled: "the session asking whether Slack is configured, granted only for the chief",
  ownsChild: "the claimed parent of a relayed child call",
  recordsChild: "the session asking whether its parent's registry holds it",
  deliverFrom: "the claimed sender of a relayed delivery",
  remoteChildDeliver: "the claimed parent of a relayed delivery",
  remoteChildStatus: "the claimed parent of a relayed status read",
  remoteChildStop: "the claimed parent of a relayed stop",
  statusFrom: "the claimed caller of a relayed status read",
  waitFrom: "the claimed waiter of a relayed wait registration",
  cancelFrom: "the claimed parent of a relayed stop",
  githubPrompt: "the session asking owner for its GitHub delivery's prompt",
  githubHandoff: "the session handing a posted review back to owner",
  githubReviewEnded: "the departing review's session, telling owner its turn ended",
  issuesOrigin: "the session in its own object asking about the tracker",
};

/**
 * Every other `owner` RPC a session object calls, and why this file does not read its first
 * argument as a caller. The list is closed against the source: a method called from agent.ts that
 * is in neither list fails the test, so a new RPC has to be classified before anything is green.
 */
const NOT_A_CALLER_ARGUMENT = {
  // Account-wide answers: nothing in the call names a session.
  chiefSettings: "no caller: the chief of staff's display name, an owner setting",
  ownerClaudeTransport: "no caller: the owner's Claude transport",
  ownerCoauthor: "no caller: the owner's commit identity",
  ownerConnected: "no caller: the account's connections",
  ownerCredential: "no caller: the owner's credential for a provider",
  ownerDefaults: "no caller: the owner's model defaults",
  ownerGitHub: "no caller: the owner's GitHub App state",
  ownerRefreshCredential: "no caller: the owner's credential for a provider",
  ownerSecrets: "no caller: the owner's redaction secrets",
  // Names a target, not the caller: `owner` decides whether that session may be published from
  // the session's own records (`recordsChild`, `ownedOrigin`), never from who asked.
  publishRemote: "names the session to publish, not the caller",
  // The caller is a named field of the single object argument, which this scan does not read: the
  // runtime test drives each of these with another session's id in the field it can choose.
  childReport: "the `childPublicId` field",
  childRunFailed: "the `childPublicId` field",
  createChildForSessionObject: "the `parentPublicId` field",
  pullOwned: "the `sessionPublicId` field",
  selfQueryFor: "the `caller` field",
  sessionFacts: "the `publicId` field",
};

/** The expressions that are a calling object's own identity outright, whatever else is in scope. */
const OWN_IDENTITY = [
  /^this\.callerName\(\)$/,
  /^this\.adopted\.publicId$/,
  /^this\.adopted\?\.publicId$/,
];

/**
 * A name bound from `this.adopted` (`const adopted = this.adopted`): the only way
 * `adopted.publicId` is accepted, and only where the binding and the call share a member.
 */
const ADOPTED_BINDING = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*this\.adopted\b/g;

/** A name bound from the object's own identity (`const own = this.adopted?.publicId`). */
const IDENTITY_BINDING =
  /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(this\.callerName\(\)|this\.adopted\.publicId|this\.adopted\?\.publicId)\b/g;

/**
 * Where each class member starts. A member is a line indented exactly two spaces that declares a
 * method or property; statements inside one are indented four or more, so the last match at or
 * before an index names the member that index falls in.
 */
const MEMBER =
  /^ {2}(?:(?:private|protected|public|static|readonly|override|async)\s+)*(?:(?:get|set)\s+)?[*]?[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*(?:\(|=|:)/gm;

/**
 * Every `getByName("owner").<method>(` call in `source`, with its first argument as written, and
 * the same through the `owner()` stub helper `remoteOwnerServices` binds (`owner().ownerMcp(...)`)
 * — the seam is where a caller id would be handed over, so leaving it out would miss the point.
 *
 * The methods are found in `source` and the arguments read from `withoutComments(source)`: a call
 * hidden in a comment is counted exactly as before, while an apostrophe in a comment ("this
 * object's own session") can no longer open a quote that swallows the rest of the argument.
 */
function ownerCalls(source) {
  const calls = [];
  const call = /(?:getByName\("owner"\)|owner\(\))\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  const code = withoutComments(source);

  for (const match of source.matchAll(call)) {
    const open = match.index + match[0].length - 1;

    calls.push({ method: match[1], argument: firstArgument(code, open), index: open });
  }

  return calls;
}

/**
 * `source` with every comment blanked out and everything else left at its index: same length, same
 * line breaks, so an `index` into this text is an index into `source`. Strings and template
 * literals are copied through, escapes included, so a `//` inside one stays a string.
 */
function withoutComments(source) {
  let code = "";
  let quote;
  let index = 0;

  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];

    if (quote !== undefined) {
      code += character;

      if (character === "\\") {
        code += next ?? "";
        index += 2;

        continue;
      }

      if (character === quote) quote = undefined;

      index += 1;

      continue;
    }

    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      code += character;
      index += 1;

      continue;
    }

    if (character === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        code += " ";
        index += 1;
      }

      continue;
    }

    if (character === "/" && next === "*") {
      code += "  ";
      index += 2;

      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        code += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }

      if (index < source.length) {
        code += "  ";
        index += 2;
      }

      continue;
    }

    code += character;
    index += 1;
  }

  return code;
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

/** The index of the class member `index` falls in. */
function memberOf(index, members) {
  let member = -1;

  for (const start of members) {
    if (start > index) break;

    member = start;
  }

  return member;
}

/** The members of `source`, ascending. */
function membersOf(source) {
  return [...source.matchAll(MEMBER)].map((match) => match.index);
}

/**
 * Whether `name` is bound by `pattern` earlier in the same member as `index`: the object's own
 * record has to be in scope where the call is written, not merely somewhere in the file.
 */
function boundInMember(source, name, index, pattern) {
  const members = membersOf(source);
  const member = memberOf(index, members);

  for (const match of source.matchAll(pattern)) {
    if (match[1] !== name) continue;

    if (match.index >= index) continue;

    if (memberOf(match.index, members) === member) return true;
  }

  return false;
}

/** Whether `argument`, written at `index`, is the calling object's own record and nothing else. */
function ownIdentity(source, argument, index) {
  if (OWN_IDENTITY.some((allowed) => allowed.test(argument))) return true;

  // `adopted.publicId` only where `adopted` is bound from `this.adopted` in the same member.
  const adopted = /^([A-Za-z_$][\w$]*)\??\.publicId$/.exec(argument);

  if (adopted !== null) return boundInMember(source, adopted[1], index, ADOPTED_BINDING);

  // A local bound from the object's own identity (`const own = this.adopted?.publicId`).
  if (/^[A-Za-z_$][\w$]*$/.test(argument))
    return boundInMember(source, argument, index, IDENTITY_BINDING);

  return false;
}

test("a session object names itself to owner, never a caller", async () => {
  const source = await readFile(AGENT, "utf8");
  const calls = ownerCalls(source);

  // The scan has to be reading the real file: an empty match list would pass every assertion below.
  assert.ok(calls.length >= 10, `only ${calls.length} getByName("owner") calls found in agent.ts`);

  // The set is closed: every call is classified as carrying the caller first or as not this
  // file's to read, and a method that appears in neither fails here.
  const classified = new Set([
    ...Object.keys(CALLER_FIRST_ARGUMENT),
    ...Object.keys(NOT_A_CALLER_ARGUMENT),
  ]);

  const seen = new Set(calls.map(({ method }) => method));
  const unlisted = [...seen].filter((method) => !classified.has(method)).sort();

  assert.deepEqual(
    unlisted,
    [],
    `agent.ts calls ${JSON.stringify(unlisted)} on owner but neither list below classifies it: add it to CALLER_FIRST_ARGUMENT with the position of its caller identity, or to NOT_A_CALLER_ARGUMENT saying why it has none`,
  );

  // And the lists stay honest: a renamed or removed RPC fails rather than silently checking less.
  assert.deepEqual(
    [...classified].filter((method) => !seen.has(method)).sort(),
    [],
    "a method listed below is no longer called from agent.ts",
  );

  for (const { method, argument, index } of calls) {
    if (!Object.hasOwn(CALLER_FIRST_ARGUMENT, method)) continue;

    assert.ok(
      ownIdentity(source, argument, index),
      `${method} is called with ${JSON.stringify(argument)} as its caller identity, which is not the object's own record (${CALLER_FIRST_ARGUMENT[method]})`,
    );
  }
});

/**
 * The tracker calls a session makes, and where the acting session's identity sits in each. The
 * rule is the `owner` calls' rule: the value is the calling object's own record (`actor`, bound from
 * `await this.issuesActor(...)`, which reads `this.adopted` or `owner`'s own conversation records),
 * never tool input. The tool schema has no session, actor or parent field at all.
 *
 * The list is closed against the source in both directions: a tracker method called from agent.ts
 * that is in neither list fails, and a method listed here that is no longer called fails too.
 */
const TRACKER_IDENTITY_FIELDS = {
  issuesAccess: "actor",
  createIssue: "author",
  updateIssue: "by",
  addComment: "author",
  createEpic: "author",
  updateEpic: "by",
};

const TRACKER_NO_IDENTITY = {
  settings: "the tracker switch names no session",
  listProjects: "the project list names no session",
  resolve: "a code names a project, not a caller",
  announceProjects: "codes name projects, not a caller",
  getIssue: "reads one issue by number",
  listIssues: "reads a page of issues",
  linkPull: "the link names a pull request, not a caller",
  unlinkPull: "the link names a pull request, not a caller",
  linkSession: "the link names a child session, not the caller",
};

/** `actor.id` where `actor` is bound from `await this.issuesActor(` earlier in the same member. */
const ISSUES_ACTOR_BINDING = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+this\.issuesActor\(/g;

/** Every call to one of `methods` in `source`, with the text of its argument list. */
function methodCalls(source, methods) {
  const code = withoutComments(source);
  const calls = [];

  for (const method of methods) {
    const pattern = new RegExp("[.]" + "\\s*" + method + "\\s*[(]", "g");

    for (const match of source.matchAll(pattern)) {
      const open = match.index + match[0].length - 1;
      calls.push({ method, argument: argumentText(code, open), index: match.index });
    }
  }

  return calls.sort((a, b) => a.index - b.index);
}

/** The text inside the parentheses at `open`, up to the matching close. */
function argumentText(source, open) {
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
      if (depth === 0) return source.slice(open + 1, index);
      depth -= 1;
    }
  }

  throw new Error(`an unbalanced tracker call in src/agent.ts at ${open}`);
}

/** The expression of `field` in an object argument, or undefined when the argument has none. */
function fieldExpression(argument, field) {
  let depth = 0;
  let quote;

  for (let index = 0; index < argument.length; index += 1) {
    const character = argument[index];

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
    else if (character === ")" || character === "]" || character === "}") depth -= 1;
    else if (
      argument.startsWith(`${field}:`, index) &&
      !/[A-Za-z0-9_$]/.test(argument[index - 1] ?? "")
    ) {
      // The value runs to the next comma at this field's own depth, so nested objects, calls and
      // arrays stay inside it.
      const fieldDepth = depth;
      let end = index + field.length + 1;
      let inner = depth;

      while (end < argument.length) {
        const next = argument[end];

        if (next === "(" || next === "[" || next === "{") inner += 1;
        else if (next === ")" || next === "]" || next === "}") {
          if (inner === fieldDepth) break;
          inner -= 1;
        } else if (next === "," && inner === fieldDepth) break;

        end += 1;
      }

      return argument.slice(index + field.length + 1, end).trim();
    }
  }

  return undefined;
}

test("a session names itself in every tracker call, never a caller", async () => {
  const source = await readFile(AGENT, "utf8");
  const methods = [...Object.keys(TRACKER_IDENTITY_FIELDS), ...Object.keys(TRACKER_NO_IDENTITY)];
  const calls = methodCalls(source, methods);

  assert.ok(calls.length >= 10, `only ${calls.length} tracker calls found in agent.ts`);

  const seen = new Set(calls.map(({ method }) => method));
  const unlisted = [...seen].filter((method) => !methods.includes(method)).sort();

  assert.deepEqual(
    unlisted,
    [],
    `agent.ts calls ${JSON.stringify(unlisted)} on a tracker object but the lists above do not classify it`,
  );
  assert.deepEqual(
    methods.filter((method) => !seen.has(method)).sort(),
    [],
    "a tracker method listed above is no longer called from agent.ts",
  );

  for (const { method, argument, index } of calls) {
    const field = TRACKER_IDENTITY_FIELDS[method];

    if (field === undefined) continue;

    const expression = fieldExpression(argument, field);

    const own =
      expression !== undefined &&
      (OWN_IDENTITY.some((allowed) => allowed.test(expression)) ||
        (/^([A-Za-z_$][\w$]*)\.id$/.test(expression) &&
          boundInMember(
            source,
            /^([A-Za-z_$][\w$]*)\.id$/.exec(expression)[1],
            index,
            ISSUES_ACTOR_BINDING,
          )));

    assert.ok(
      own,
      `${method} is called with ${JSON.stringify(expression)} as its session identity, which is not the object's own record (${field})`,
    );
  }
});
