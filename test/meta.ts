/**
 * The per-test metadata this repository's suite uses. Vitest types `TaskMeta` as an empty interface
 * for exactly this augmentation: a hook reads it to prepare the right home before a test's own
 * budget starts.
 */
declare module "vitest" {
  interface TaskMeta {
    /** The home a scenario starts from: `owner` unless it says otherwise. */
    home?: "owner" | "session-object";
    /** The parity harness prepares the home itself, so a file's hook leaves this test alone. */
    prepared?: boolean;
  }
}

export {};
