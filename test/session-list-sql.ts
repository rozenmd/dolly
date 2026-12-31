import { vi } from "vite-plus/test";

export function observeListWrites(sql: SqlStorage) {
  const exec = vi.spyOn(sql, "exec");

  const writes = () =>
    exec.mock.calls.flatMap(([query], index) => {
      const written = exec.mock.results[index]?.value?.rowsWritten ?? 0;

      return written > 0 &&
        /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|REPLACE\s+INTO)\s+session_list\b/i.test(
          query,
        )
        ? [written]
        : [];
    });

  return {
    rowsWritten: () => writes().reduce((sum, written) => sum + written, 0),
    writingStatements: () => writes().length,
    reset: () => exec.mockClear(),
    restore: () => exec.mockRestore(),
  };
}
