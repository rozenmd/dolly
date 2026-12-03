import { useSyncExternalStore } from "react";
import { registerGoModels } from "../../../src/model-capabilities";
import type { OpenCodeGoStatus } from "./api";

type GoModels = NonNullable<OpenCodeGoStatus["models"]>;

let current: GoModels = [];
const listeners = new Set<() => void>();

/**
 * The OpenCode Go models the account may use, from the Worker's status (`GET
 * /api/auth/opencode-go`): empty while Go isn't connected. Their efforts are registered with
 * model-capabilities so the effort pickers offer what each model accepts.
 */
export function setGoModels(status: Pick<OpenCodeGoStatus, "connected" | "models">) {
  current = status.connected ? (status.models ?? []) : [];
  registerGoModels(current);

  for (const listener of listeners) listener();
}

export const goModels = () => current;

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** The account's Go models; rerenders when Settings or startup reads a new list. */
export const useGoModels = () => useSyncExternalStore(subscribe, goModels, goModels);
