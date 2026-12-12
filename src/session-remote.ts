import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type { ChildCheckout } from "./child-report";
import type { ChildStart } from "./coordination";
import { branchFor, type WorkspaceConfig, type WorkspaceState } from "./workspace";
import { isLocalConversationId, parsePublicId } from "./session-id";

export type RemoteChild = { publicId: string };

export const SESSION_OBJECT_PARENTS_MAX = 20;

export const SESSION_OBJECTS_KEY = "settings:session-objects";

const ParentId = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.makeFilter((id) => parsePublicId(id) !== undefined || isLocalConversationId(id)),
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((id: string) => id.toLowerCase()),
    encode: SchemaGetter.transform((id: string) => id),
  }),
);

const Parents = Schema.optional(
  Schema.Array(ParentId).check(Schema.isMaxLength(SESSION_OBJECT_PARENTS_MAX)),
);

const StoredKindSwitch = Schema.optional(Schema.Unknown);

const PutKindSwitch = Schema.optional(Schema.Boolean);

const StoredSessionObjectsSetting = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Parents,
  web: StoredKindSwitch,
  orchestrator: StoredKindSwitch,
  chief: StoredKindSwitch,
  automation: StoredKindSwitch,
});

export const SessionObjectsSettingBody = Schema.Struct({
  enabled: Schema.Boolean,
  parents: Parents,
  web: PutKindSwitch,
  orchestrator: PutKindSwitch,
  chief: PutKindSwitch,
  automation: PutKindSwitch,
});

export function sessionObjectParents(parents: readonly string[]): readonly string[] | undefined {
  const decoded = Schema.decodeUnknownOption(Parents)(parents);

  return Option.isNone(decoded) ? undefined : decoded.value;
}

export type SessionObjectSwitchKind = "web" | "orchestrator" | "chief" | "automation";

export type SessionObjectsSetting = {
  enabled: boolean;
  parents?: readonly string[];
                                                                        
  web?: boolean;
                                              
  orchestrator?: boolean;

  chief?: boolean;

  automation?: boolean;
};

export function sessionObjectKindEnabled(
  setting: SessionObjectsSetting,
  kind: SessionObjectSwitchKind,
): boolean {
  return setting[kind] === true;
}

export async function storedSessionObjects(
  storage: Pick<DurableObjectStorage, "get">,
): Promise<SessionObjectsSetting> {
  const stored = await storage.get<unknown>(SESSION_OBJECTS_KEY);

  if (stored === undefined) return { enabled: false };

  if (Schema.is(Schema.Boolean)(stored)) return { enabled: stored };

  const decoded = Schema.decodeUnknownOption(StoredSessionObjectsSetting)(stored);

  if (Option.isNone(decoded)) return { enabled: false };

  return {
    enabled: decoded.value.enabled,
    ...(decoded.value.parents !== undefined && { parents: [...decoded.value.parents] }),
    ...(decoded.value.web !== undefined && { web: decoded.value.web === true }),
    ...(decoded.value.orchestrator !== undefined && {
      orchestrator: decoded.value.orchestrator === true,
    }),
    ...(decoded.value.chief !== undefined && { chief: decoded.value.chief === true }),
    ...(decoded.value.automation !== undefined && {
      automation: decoded.value.automation === true,
    }),
  };
}

const RemoteStatusSchema = Schema.Struct({
  state: Schema.Literals(["running", "idle", "error"]),
                                                                   
  lastAssistant: Schema.optional(Schema.String),
                                                                                               
  tail: Schema.Array(Schema.String),
                                                                                                 
  evidence: Schema.optional(Schema.String),

  title: Schema.optional(Schema.String),

  stopped: Schema.optional(Schema.Literals(["error", "aborted"])),
                                                                                                    
  errorMessage: Schema.optional(Schema.String),

  published: Schema.optional(Schema.Boolean),
});

export type RemoteStatus = typeof RemoteStatusSchema.Type;

export function readStatusAnswer(answer: RemoteStatus): RemoteStatus | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const value: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(RemoteStatusSchema)(value));
}

const StatusFromAnswerSchema = Schema.Union([

  Schema.Struct({ status: RemoteStatusSchema, registered: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ error: Schema.String }),
]);

export type StatusFromAnswer = typeof StatusFromAnswerSchema.Type;

export function readStatusFromAnswer(answer: StatusFromAnswer): StatusFromAnswer | undefined {
  // SAFETY: as above: an `owner` ahead of this build answers a shape its own type does not describe.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(StatusFromAnswerSchema)(wire));
}

const WaiterAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export const WaiterAnswer = WaiterAnswerSchema;

export type WaiterAnswer = typeof WaiterAnswerSchema.Type;

export function readWaiterAnswer(answer: WaiterAnswer): WaiterAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(WaiterAnswerSchema)(wire));
}

const CHILD_MARK = "\u0000";

export const REMOTE_CHILD_PLACEHOLDER = `${CHILD_MARK}child${CHILD_MARK}`;

export const REMOTE_CHILD_TOKEN = branchFor(REMOTE_CHILD_PLACEHOLDER);

export type RemoteChildConfig = {
                                                                                           
  workspace?: WorkspaceState;
                                                                           
  checkout: ChildCheckout;
                                                                                                   
  tools?: readonly string[];
                                                             
  keepsAskOwner: boolean;
                                                                                          
  start: ChildStart;
                                          
  title: string;
};

export interface RemoteSessions {

  enabled(parentPublicId: () => Promise<string>): Promise<boolean>;

  create(input: {
    spawnKey: string;
    parentPublicId: string;
    model: string;
    thinkingLevel?: string;
    prompt: string;

    contentDigest?: string;
    requestId: string;
    workspace: RemoteChildConfig;
    mode: string;
    depth: number;
  }): Promise<RemoteChild | { error: string }>;

  deliver(
    publicId: string,
    message: {
      requestId: string;
      content: string;
      whenBusy?: "steer" | "followUp";
                                                                                      
      automated?: true;
    },
  ): Promise<{ ok: true } | { ok: false; error: string; permanent?: true }>;

  status(publicId: string, lines: number, options?: { stateOnly?: boolean }): Promise<RemoteStatus>;
  stop(publicId: string): Promise<{ ok: boolean }>;

  publish(publicId: string): Promise<void>;
}

const resolveBranch = (value: string, publicId: string) =>
  value.replaceAll(REMOTE_CHILD_TOKEN, branchFor(publicId));

const resolveCheckoutConfig = (config: WorkspaceConfig, publicId: string): WorkspaceConfig => ({
  ...config,
  branch: resolveBranch(config.branch, publicId),
});

export function resolveWorkspaceIds(workspace: WorkspaceState, publicId: string): WorkspaceState {
  return {
    ...workspace,
    ...(workspace.config && {
      config: resolveCheckoutConfig(workspace.config, publicId),
    }),
    ...(workspace.attached && {
      attached: workspace.attached.map((attached) => resolveCheckoutConfig(attached, publicId)),
    }),
  };
}

function resolveConfigIds(config: RemoteChildConfig, publicId: string): RemoteChildConfig {
  const workspace = config.workspace;

  return {
    ...config,
    ...(workspace && { workspace: resolveWorkspaceIds(workspace, publicId) }),
    checkout:
      config.checkout.kind === "shared" || config.checkout.kind === "isolated"
        ? { ...config.checkout, branch: resolveBranch(config.checkout.branch, publicId) }
        : config.checkout,
  };
}

export function resolveRemoteIds(value: string, publicId: string): string;
export function resolveRemoteIds(value: RemoteChildConfig, publicId: string): RemoteChildConfig;
export function resolveRemoteIds(
  value: string | RemoteChildConfig,
  publicId: string,
): string | RemoteChildConfig {
  return Schema.is(Schema.String)(value)
    ? resolveBranch(value, publicId)
    : resolveConfigIds(value, publicId);
}
