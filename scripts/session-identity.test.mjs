import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const AGENT = new URL("../src/agent.ts", import.meta.url);

const CALLER_FIRST_ARGUMENT = {
  ownerConnections: "the web session routing the owner's connections tool",
  ownerPublicBaseUrl: "the session borrowing the public base for its child links",
  ownerResolvePapercuts: "the session resolving papercuts in the owner's log",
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
  instructionProvenance: "the session in its own object resolving its instruction scope",
};

const NOT_A_CALLER_ARGUMENT = {
  githubAutomaticReview: "no caller: whether the owner enabled automatic review",
  chiefSettings: "no caller: the chief of staff's display name, an owner setting",
  ownerClaudeTransport: "no caller: the owner's Claude transport",
  ownerCoauthor: "no caller: the owner's commit identity",
  ownerConnected: "no caller: the account's connections",
  ownerCredential: "no caller: the owner's credential for a provider",
  ownerDefaults: "no caller: the owner's model defaults",
  ownerGitHub: "no caller: the owner's GitHub App state",
  ownerRefreshCredential: "no caller: the owner's credential for a provider",
  ownerSecrets: "no caller: the owner's redaction secrets",

  publishRemote: "names the session to publish, not the caller",

  childReport: "the `childPublicId` field",
  childRunFailed: "the `childPublicId` field",
  createChildForSessionObject: "the `parentPublicId` field",
  pullOwned: "the `sessionPublicId` field",
  selfQueryFor: "the `caller` field",
  sessionFacts: "the `publicId` field",
};

const OWN_IDENTITY = [
  /^this\.callerName\(\)$/,
  /^this\.adopted\.publicId$/,
  /^this\.adopted\?\.publicId$/,
];

const ADOPTED_BINDING = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*this\.adopted\b/g;

const IDENTITY_BINDING =
  /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(this\.callerName\(\)|this\.adopted\.publicId|this\.adopted\?\.publicId)\b/g;

const MEMBER =
  /^ {2}(?:(?:private|protected|public|static|readonly|override|async)\s+)*(?:(?:get|set)\s+)?[*]?[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*(?:\(|=|:)/gm;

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

function memberOf(index, members) {
  let member = -1;

  for (const start of members) {
    if (start > index) break;

    member = start;
  }

  return member;
}

function membersOf(source) {
  return [...source.matchAll(MEMBER)].map((match) => match.index);
}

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

function ownIdentity(source, argument, index) {
  if (OWN_IDENTITY.some((allowed) => allowed.test(argument))) return true;

  const adopted = /^([A-Za-z_$][\w$]*)\??\.publicId$/.exec(argument);

  if (adopted !== null) return boundInMember(source, adopted[1], index, ADOPTED_BINDING);

  if (/^[A-Za-z_$][\w$]*$/.test(argument))
    return boundInMember(source, argument, index, IDENTITY_BINDING);

  return false;
}

test("a session object names itself to owner, never a caller", async () => {
  const source = await readFile(AGENT, "utf8");
  const calls = ownerCalls(source);

  assert.ok(calls.length >= 10, `only ${calls.length} getByName("owner") calls found in agent.ts`);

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
  projectOwner: "the owner object reads the project's assignment",
  ownerReplyClaim: "the owner object claims a reply for the assigned session",
  ownerReplyRetarget: "the owner object redirects a reply to the assigned session",
  ownerReplySettle: "the owner object records a reply outcome",
};

const ISSUES_ACTOR_BINDING = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+this\.issuesActor\(/g;

function trackerCalls(source) {
  const code = withoutComments(source);
  const members = membersOf(code);
  const aliases = new Map();
  const calls = [];

  for (const match of code.matchAll(/this\.env\.PROJECTS\.getByName\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = open + argumentText(code, open).length + 2;
    const direct = /^\s*\.\s*([\w$]+)\s*\(/.exec(code.slice(end));

    if (direct !== null) {
      calls.push(direct[1]);
      continue;
    }

    const member = memberOf(match.index, members);
    const binding = /\bconst\s+([\w$]+)\s*=\s*$/.exec(code.slice(member, match.index));

    if (binding !== null) {
      const names = aliases.get(member) ?? new Set();
      names.add(binding[1]);
      aliases.set(member, names);
    }
  }

  for (const match of code.matchAll(/([\w$]+)\s*\.\s*([\w$]+)\s*\(/g)) {
    const [, receiver, method] = match;

    if (aliases.get(memberOf(match.index, members))?.has(receiver)) calls.push(method);
  }

  return calls;
}

function trackerIdentityCalls(source) {
  const code = withoutComments(source);
  const calls = [];

  for (const match of source.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const method = match[1];

    if (!Object.hasOwn(TRACKER_IDENTITY_FIELDS, method)) continue;

    const open = match.index + match[0].length - 1;
    calls.push({ method, argument: argumentText(code, open), index: open });
  }

  return calls;
}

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
  const calls = trackerCalls(source);

  assert.ok(calls.length >= 10, `only ${calls.length} tracker calls found in agent.ts`);

  const seen = new Set(calls);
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

  for (const { method, argument, index } of trackerIdentityCalls(source)) {
    const field = TRACKER_IDENTITY_FIELDS[method];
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
