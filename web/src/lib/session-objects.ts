import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isLocalConversationId, parsePublicId } from "../../../src/session-id";
import {
  SESSION_OBJECT_PARENTS_MAX,
  type SessionObjectsSetting,
} from "../../../src/session-objects-contract";
import { request, RequestError } from "./api";

const ParentId = Schema.String.check(
  Schema.makeFilter((id) => parsePublicId(id) === id || isLocalConversationId(id)),
);

const SessionObjectsResponse = Schema.fromJsonString(
  Schema.Struct({
    enabled: Schema.Boolean,
    parents: Schema.optional(
      Schema.Array(ParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
    ),
    web: Schema.optional(Schema.Boolean),
    orchestrator: Schema.optional(Schema.Boolean),
    chief: Schema.optional(Schema.Boolean),
    automation: Schema.optional(Schema.Boolean),
    github: Schema.optional(Schema.Boolean),
  }),
);

const path = "/settings/session-objects";

export const sessionObjectSwitches = [
  { key: "enabled", label: "New workers from owner-hosted direct parents" },
  { key: "web", label: "New web sessions" },
  { key: "orchestrator", label: "New orchestrators" },
  { key: "chief", label: "New chief sessions" },
  { key: "automation", label: "New automation runs" },
  { key: "github", label: "New GitHub threads and reviews" },
] as const;

export function sessionObjectsView(setting: SessionObjectsSetting) {
  const switches = sessionObjectSwitches.map(({ key, label }) => ({
    key,
    label,
    on: setting[key] === true,
  }));

  const count = switches.filter(({ on }) => on).length;

  const summary =
    count === 0 ? "All off" : count === switches.length ? "All on" : `Mixed (${count} of 6 on)`;

  return {
    switches,
    summary,
    parents: setting.parents,
    parentsIgnored: !setting.enabled,
  };
}

export function sessionObjectsTarget(on: boolean) {
  return { enabled: on, web: on, orchestrator: on, chief: on, automation: on, github: on };
}

export function matchesSessionObjectsTarget(setting: SessionObjectsSetting, on: boolean) {
  return (
    setting.parents === undefined && sessionObjectSwitches.every(({ key }) => setting[key] === on)
  );
}

export function decodeSessionObjects(text: string): SessionObjectsSetting {
  const decoded = Schema.decodeUnknownOption(SessionObjectsResponse, { onExcessProperty: "error" })(
    text,
  );

  if (Option.isNone(decoded)) throw new Error("The API returned an unexpected settings value.");

  return decoded.value;
}

export async function readSessionObjects(signal?: AbortSignal) {
  return decodeSessionObjects(await request(path, undefined, signal));
}

export function writeSessionObjects(on: boolean) {
  return request(path, sessionObjectsTarget(on), undefined, "PUT");
}

export function sessionObjectsError(cause: unknown) {
  if (cause instanceof RequestError) return `HTTP ${cause.status}: ${cause.message}`;

  if (cause instanceof TypeError) return `Network error: ${cause.message}`;

  return cause instanceof Error ? cause.message : "Unexpected error.";
}
