export const SESSION_OBJECT_PARENTS_MAX = 20;

export type SessionObjectSwitchKind = "web" | "orchestrator" | "chief" | "automation" | "github";

export type SessionObjectsSetting = {
  enabled: boolean;
  parents?: readonly string[];

  web?: boolean;

  orchestrator?: boolean;

  chief?: boolean;

  automation?: boolean;
  github?: boolean;
};
