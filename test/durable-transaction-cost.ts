import { vi } from "vite-plus/test";

export function watchTransactionCost(storage: DurableObjectStorage) {
  const reads = vi.fn();
  const writes = vi.fn();
  const transaction = storage.transaction.bind(storage);

  vi.spyOn(storage, "transaction").mockImplementation((work) =>
    transaction(async (tx) => {
      const get = tx.get.bind(tx);
      const put = tx.put.bind(tx);

      const read = vi.spyOn(tx, "get").mockImplementation((...args) => {
        reads(args[0]);

        return get(...args);
      });

      const write = vi.spyOn(tx, "put").mockImplementation((...args) => {
        writes(args[0]);

        return put(...args);
      });

      try {
        return await work(tx);
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
    }),
  );

  return { reads, writes };
}
