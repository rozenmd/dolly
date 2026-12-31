import { vi } from "vite-plus/test";

export function observeListWrites(sql: SqlStorage) {
  const exec = vi.spyOn(sql, "exec");

  return {
    rowsWritten: () =>
      exec.mock.calls.reduce(
        (sum, [query], index) =>
          /\b(?:INTO|UPDATE|FROM)\s+session_list\b/i.test(query)
            ? sum + (exec.mock.results[index]?.value?.rowsWritten ?? 0)
            : sum,
        0,
      ),
    reset: () => exec.mockClear(),
    restore: () => exec.mockRestore(),
  };
}
