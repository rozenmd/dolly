declare module "vitest" {
  interface TaskMeta {
    home?: "owner" | "session-object";
    prepared?: boolean;
  }
}

export {};
