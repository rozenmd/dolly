import { useSyncExternalStore } from "react";
import { registerGoModels } from "../../../src/model-capabilities";
import type { OpenCodeGoStatus } from "./api";

type GoModels = NonNullable<OpenCodeGoStatus["models"]>;

let current: GoModels = [];
const listeners = new Set<() => void>();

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

export const useGoModels = () => useSyncExternalStore(subscribe, goModels, goModels);
