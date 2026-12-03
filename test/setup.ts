import { beforeEach } from "vite-plus/test";
import { resetStorage } from "./storage";

/**
 * These tests run without per-file isolation (vitest.config.ts), so every file in a worker shares
 * one Miniflare instance. Start each test from empty Durable Object and R2 storage: `reset()` alone
 * misses Durable Objects a previous test's `abortAllDurableObjects()` stopped, and never touches R2.
 * See test/storage.ts.
 */
beforeEach(resetStorage);
