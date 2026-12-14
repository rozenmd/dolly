export const TASK_MODES = ["continue", "new"] as const;

export type TaskMode = (typeof TASK_MODES)[number];
