import { type DurableObject } from "cloudflare:workers";
import type { Env } from "../src/env";

type Binding = {
  [K in keyof Env]-?: Env[K] extends DurableObjectNamespace ? K : never;
}[keyof Env];

export const touchedObjects = new Map<string, { name: Binding; id: DurableObjectId }>();

export function trackObject<State extends DurableObjectState>(
  name: Binding,
  ObjectClass: new (state: State, env: Env) => DurableObject<Env>,
) {
  return class extends ObjectClass {
    constructor(state: State, bindings: Env) {
      touchedObjects.set(`${name}:${state.id}`, { name, id: state.id });
      super(state, bindings);
    }
  };
}
