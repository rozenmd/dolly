import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import {
  CHECKPOINT_TIMEOUT_MS,
  checkoutDiagnosticsScript,
  checkoutScript,
  restoreNotice,
  type WorkspaceSetup,
  type WorkspaceSnapshot,
} from "../src/workspace";
import type { Sandbox } from "../src/sandbox";

const config = {
  repository: "owner/project",
  ref: "main",
  branch: "dolly/test",
  networkHosts: [],
};

it("prepares a warm workspace only once without repeating checkout", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    let checkouts = 0;
    Object.assign(instance, {
      container: () => Effect.void,
      installDependencies: () => Effect.succeed(undefined),
      execute: () =>
        Effect.sync(() => {
          checkouts++;

          return { stdout: "", stderr: "", exitCode: 0 };
        }),
    });
    expect(await instance.prepare(config)).toMatchObject({ ref: "main" });
    await instance.prepare(config);
    await instance.prepare(config);
    expect(checkouts).toBe(1);
    await instance.restart();
    await instance.prepare(config);
    expect(checkouts).toBe(2);
  });
});

it("exposes checkout stderr and permits retry after a failed setup", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    let checkouts = 0;
    let diagnostics = 0;
    Object.assign(instance, {
      container: () => Effect.void,
      installDependencies: () => Effect.succeed(undefined),
      execute: (command: string) =>
        Effect.sync(() => {
          if (command === checkoutDiagnosticsScript) {
            diagnostics++;

            return { stdout: "phase: resolve_ref", stderr: "", exitCode: 0 };
          }

          return {
            stdout: "",
            stderr: checkouts++ === 0 ? "fatal: remote ref main not found" : "",
            exitCode: checkouts === 1 ? 1 : 0,
          };
        }),
    });
    let failure: unknown;

    try {
      await instance.prepare(config);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      operation: "workspace.checkout",
      message: "Git checkout failed (exit 1): fatal: remote ref main not found",
    });
    expect(diagnostics).toBe(1);
    await instance.prepare(config);
    expect(checkouts).toBe(2);
    expect(diagnostics).toBe(1);
  });
});

it("collects bounded diagnostics after a checkout timeout without masking the timeout", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    const calls: { command: string; timeout: number }[] = [];
    Object.assign(instance, {
      container: () => Effect.void,
      installDependencies: () => Effect.succeed(undefined),
      execute: (command: string, _cwd: string, timeout: number) => {
        calls.push({ command, timeout });

        return command === checkoutDiagnosticsScript
          ? Effect.fail(new Error("Diagnostic probe unavailable"))
          : Effect.never.pipe(Effect.timeout("1 millis"));
      },
    });
    await expect(instance.prepare(config)).rejects.toHaveProperty("_tag", "TimeoutError");
    expect(calls).toHaveLength(2);
    expect(calls[0].timeout).toBe(120);
    expect(calls[1]).toEqual({ command: checkoutDiagnosticsScript, timeout: 10 });
  });
});

it("preserves checkout errors even when the diagnostic probe defects", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    Object.assign(instance, {
      container: () => Effect.void,
      installDependencies: () => Effect.succeed(undefined),
      execute: (command: string) =>
        command === checkoutDiagnosticsScript
          ? Effect.die("Diagnostic process crashed")
          : Effect.succeed({
              stdout: "",
              stderr: "fatal: index.lock exists",
              exitCode: 128,
            }),
    });
    await expect(instance.prepare(config)).rejects.toMatchObject({
      operation: "workspace.checkout",
      message: "Git checkout failed (exit 128): fatal: index.lock exists",
    });
  });
});

it("propagates rejected workspace calls without unhandled RPC rejections", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  const config = {
    repository: "owner/project",
    ref: "main",
    branch: "dolly/test",
    networkHosts: [],
  };

  await runInDurableObject(sandbox, async (_, state) => {
    await state.storage.put("workspace", config);
  });

  expect(await sandbox.prepareSettled({ ...config, ref: "other" })).toEqual({
    failure: {
      operation: "workspace.configure",
      message: "This conversation already owns a different workspace",
      details: null,
    },
  });

  const failure = await runInDurableObject(sandbox, (instance) =>
    instance.prepare({ ...config, ref: "other" }).then(
      () => undefined,
      (error) => error,
    ),
  );

  expect(failure).toMatchObject({ operation: "workspace.configure" });
});

it("reports a missing Container binding as an ordinary setup failure", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  const config = {
    repository: "owner/project",
    ref: "main",
    branch: "dolly/test",
    networkHosts: [],
  };

  expect(await sandbox.warm(config)).toEqual({ queued: true });
  await expect
    .poll(() => runInDurableObject(sandbox, (_, state) => state.storage.get("workspace:setup")))
    .toMatchObject({ state: "failed", error: "Sandbox Container binding is not configured" });

  expect(await sandbox.prepareSettled(config)).toMatchObject({
    failure: {
      operation: "sandbox.container",
      message: "Sandbox Container binding is not configured",
    },
  });
});

it("starts setup asynchronously and makes concurrent tools join one checkout/install", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const gate = Promise.withResolvers<void>();
    let checkouts = 0;
    let installs = 0;
    let toolDone = false;
    Object.assign(instance, {
      container: () => Effect.void,
      execute: () =>
        Effect.sync(() => {
          checkouts++;

          return { stdout: "", stderr: "", exitCode: 0 };
        }),
      installDependencies: () =>
        Effect.tryPromise(async () => {
          installs++;
          await gate.promise;
        }),
    });
    expect(await instance.warm(config)).toEqual({ queued: true });

    const tool = instance.prepare(config).then(() => {
      toolDone = true;
    });

    try {
      await expect
        .poll(() => state.storage.get("workspace:setup"))
        .toMatchObject({ state: "installing" });
      await tool;
      expect(toolDone).toBe(true);
      expect(await instance.diagnostics()).toMatchObject({
        setup: { state: "installing" },
      });
    } finally {
      gate.resolve();
      await tool;
    }

    expect(checkouts).toBe(1);
    expect(installs).toBe(1);
    expect(toolDone).toBe(true);
    await instance.alarm();
    expect(checkouts).toBe(1);
  });
});

it("confirmed restart cancels in-flight setup instead of waiting for the install deadline", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    Object.assign(instance, {
      container: () => Effect.void,
      execute: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
      installDependencies: () => Effect.never,
    });
    await instance.warm(config);
    await expect
      .poll(() => state.storage.get("workspace:setup"))
      .toMatchObject({ state: "installing" });
    await instance.restart();
    expect(await state.storage.get("workspace")).toEqual(config);
  });
});

it("reports dependency setup warnings without blocking checkout or repeating setup", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    let installs = 0;
    Object.assign(instance, {
      container: () => Effect.void,
      execute: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
      installDependencies: () =>
        Effect.sync(() => {
          installs++;

          return { error: "Package registry is unavailable", dependencies: "failed" };
        }),
    });
    await instance.prepare(config);
    expect(await instance.waitForDependencies()).toMatchObject({
      state: "warning",
      error: "Package registry is unavailable",
      dependencies: "failed",
    });
    await instance.prepare(config);
    expect(installs).toBe(1);
  });
});

it("cancels dependency setup before restarting", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    let installing = false;
    let cancelled = false;
    Object.assign(instance, {
      container: () => Effect.succeed({ interceptAllOutboundHttp: async () => {} }),
      execute: (command: string) =>
        command.endsWith("python3 /usr/local/lib/dolly-setup.py --once")
          ? Effect.sync(() => {
              installing = true;
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  cancelled = true;
                }),
              ),
            )
          : Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
    });
    await instance.warm(config);
    await expect.poll(() => installing).toBe(true);
    await instance.restart();
    expect(cancelled).toBe(true);
  });
});

it("can inspect an unstarted sandbox without invoking preparation or starting a container", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance) => {
    Object.assign(instance, {
      container: () => Effect.die("Diagnostics must not initialize a container"),
    });
    expect(await instance.diagnostics()).toMatchObject({ running: false });
  });
});

function fakeContainer() {
  const starts: Parameters<Container["start"]>[0][] = [];
  const commands: string[] = [];

  let running = true;

  const container = {
    runningReads: 0,
    get running() {
      container.runningReads++;

      return running;
    },
    set running(value: boolean) {
      running = value;
    },
    images: { sandbox: "sandbox-image" },
    starts,
    commands,
    runCommand: async () => 0,
    async exec(_cmd: string[], options?: ContainerExecOptions) {
      commands.push(options?.env?.DOLLY_COMMAND ?? "");

      return {
        stdout: null,
        stderr: null,
        exitCode: Promise.resolve(await container.runCommand()),
      };
    },
    start(options: Parameters<Container["start"]>[0]) {
      const labels = Object.entries(options?.labels ?? {});
      const utf8 = new TextEncoder();

      if (
        labels.length > 10 ||
        labels.some(
          ([name, value]) =>
            !name ||
            utf8.encode(name).length > 16 ||
            utf8.encode(value).length > 64 ||
            /\p{Cc}/u.test(name) ||
            /\p{Cc}/u.test(value),
        )
      )
        throw new Error("Invalid container labels");

      starts.push(options);
      container.running = true;
    },
    inspect: async () => ({ labels: starts.at(-1)?.labels ?? {}, image: "sandbox-image" }),
    destroy: async () => {
      container.running = false;
    },
    interceptAllOutboundHttp: async (_binding: Fetcher) => {},
    interceptOutboundHttps: async () => {},
    setInactivityTimeout: async () => {},
    snapshotContainer: async () => ({ id: `snapshot-${starts.length}`, size: 1 }),
  };

  return container;
}

function withContainer(
  instance: Sandbox,
  state: DurableObjectState,
  container: ReturnType<typeof fakeContainer>,
  stubDependencies = true,
) {
  const ctx = {
    id: state.id,
    storage: state.storage,
    container,
    waitUntil: (promise: Promise<unknown>) => state.waitUntil(promise),
  };

  const files = new Map<string, string>();

  const fileSystem = {
    stat: async (path: string) =>
      files.has(path) ? { type: "file", size: BigInt(files.get(path)!.length) } : null,
    readFile: async (path: string) => new Response(files.get(path) ?? ""),
    writeFile: async (path: string, content: string) => {
      files.set(path, content);
    },
    mkdir: async () => {},
  };

  Object.defineProperty(instance, "ctx", { value: ctx });
  Object.assign(instance, {
    ...(stubDependencies && { installDependencies: () => Effect.succeed(undefined) }),
    files: () => Effect.succeed(fileSystem),
  });

  return fileSystem;
}

it("waits for an in-progress container snapshot before checkpointing", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = fakeContainer();
    withContainer(instance, state, container);
    await instance.prepare(config);
    let attempts = 0;
    container.snapshotContainer = async () => {
      attempts += 1;

      if (attempts === 1)
        throw new DOMException(
          "A snapshot is already in progress for this container. Wait for it to complete.",
          "OperationError",
        );

      return { id: "snapshot-after-conflict", size: 1 };
    };

    await expect(instance.checkpoint("turn-after-conflict")).resolves.toMatchObject({
      id: "snapshot-after-conflict",
      turnId: "turn-after-conflict",
    });
    expect(attempts).toBe(2);
  });
});

it("gives large snapshots more than two minutes and explains a timed-out save", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = fakeContainer();
    withContainer(instance, state, container);

    expect(CHECKPOINT_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * 60_000);

    await instance.prepare(config);
    await expect(instance.checkpoint("turn-1")).resolves.toMatchObject({ turnId: "turn-1" });
    const restorePoint = await state.storage.get<{ id: string }>("snapshot:checkpoint");

    await instance.run("printf work > unsaved.txt");

    Object.assign(instance, { checkpointTimeoutMs: 50 });
    let inProgress = true;
    container.snapshotContainer = async () => {
      if (inProgress)
        throw new DOMException(
          "A snapshot is already in progress for this container. Wait for it to complete.",
          "OperationError",
        );

      return { id: "snapshot-after-stall", size: 1 };
    };

    await expect(instance.checkpoint("turn-2")).rejects.toThrow(
      new RegExp(
        [
          "^Workspace save timed out: the container snapshot did not finish within 0\\.05 seconds\\.\n",
          `The restore point is the last completed save, snapshot ${restorePoint!.id} saved at \\S+ \\(end of turn turn-1\\)\\.`,
          "if that container stops first, they are discarded",
        ].join("[\\s\\S]*"),
      ),
    );

    expect(await state.storage.get("snapshot:checkpoint")).toEqual(restorePoint);
    expect(await state.storage.get("workspace:unsaved")).toEqual(expect.any(Number));
    expect(await state.storage.get("snapshot:error")).toMatchObject({
      turnId: "turn-2",
      error: expect.stringContaining("Workspace save timed out"),
    });

    inProgress = false;
    await expect(instance.checkpoint("turn-3")).resolves.toMatchObject({
      id: "snapshot-after-stall",
      turnId: "turn-3",
    });
    expect(await state.storage.get("snapshot:error")).toBeUndefined();
    expect(await state.storage.get("workspace:unsaved")).toBeUndefined();
  });
});

it("tells the next repository tool, once, that a restart discarded unsaved changes", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = fakeContainer();
    withContainer(instance, state, container);
    await state.storage.put("workspace", config);
    await state.storage.put("snapshot:checkpoint", {
      id: "turn-end-snapshot",
      turnId: "turn-1",
      savedAt: Date.parse("2026-01-02T03:04:05Z"),
    });

    expect((await instance.prepare(config)).restored).toBeUndefined();
    await instance.run("printf work > unsaved.txt");

    container.running = false;
    const restored = (await instance.prepare(config)).restored;

    expect(container.starts).toEqual([
      expect.objectContaining({ containerSnapshot: { id: "turn-end-snapshot" } }),
    ]);
    expect(restored).toContain("WORKSPACE RESTORED");
    expect(restored).toContain("snapshot turn-end-snapshot saved at 2026-01-02T03:04:05.000Z");
    expect(restored).toContain("end of turn turn-1");
    expect(restored).toContain("git fetch origin dolly/test");

    expect((await instance.prepare(config)).restored).toBeUndefined();

    container.running = false;
    expect((await instance.prepare(config)).restored).toBeUndefined();

    await instance.writeFile("/workspace/repo/saved.txt", "saved");
    expect(await instance.checkpoint("turn-2")).toMatchObject({ turnId: "turn-2" });
    container.running = false;
    expect((await instance.prepare(config)).restored).toBeUndefined();

    await instance.readFile("/workspace/repo/saved.txt");
    container.running = false;
    expect((await instance.prepare(config)).restored).toBeUndefined();
    await instance.editFile("/workspace/repo/saved.txt", { old_string: "a", new_string: "b" });
    container.running = false;
    expect((await instance.prepare(config)).restored).toContain("WORKSPACE RESTORED");
  });
});

const restoreProbe = "test -f /workspace/ready && test -d /workspace/repo/.git";
const stopped = "exec() cannot be called on a container that is not running.";
const notStarted = "The container has not been started";
const restoreSnapshot = { id: "fixture-snapshot", turnId: "fixture-turn", savedAt: 1 };

const unsavedSince = 2;

const restoreOptions = {
  containerSnapshot: { id: restoreSnapshot.id },
  instance: "standard-3",
  enableInternet: false,
};

async function restoringContainer(instance: Sandbox, state: DurableObjectState) {
  const container = fakeContainer();
  container.running = false;
  withContainer(instance, state, container);
  await state.storage.put("workspace", config);
  await state.storage.put("snapshot:checkpoint", restoreSnapshot);
  await state.storage.put("workspace:unsaved", unsavedSince);
  await state.storage.put("workspace:setup", { state: "ready", updatedAt: 1 });

  return container;
}

it("retries a stopped restore with the same snapshot, announces it only after validation, and leaves healthy containers alone", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = await restoringContainer(instance, state);
    const noticeDuringProbe: unknown[] = [];
    const unsavedDuringProbe: unknown[] = [];
    container.runCommand = async () => {
      noticeDuringProbe.push(await state.storage.get("workspace:restored"));
      unsavedDuringProbe.push(await state.storage.get("workspace:unsaved"));

      if (container.commands.length === 1) {
        container.running = false;
        throw new Error(stopped);
      }

      return 0;
    };

    const result = await instance.prepare(config);
    expect(result.restored).toContain("WORKSPACE RESTORED");
    expect(noticeDuringProbe).toEqual([undefined, undefined]);
    expect(unsavedDuringProbe).toEqual([unsavedSince, unsavedSince]);
    expect(await state.storage.get("workspace:unsaved")).toBeUndefined();
    expect(await state.storage.get("snapshot:checkpoint")).toEqual(restoreSnapshot);

    const priorReads = container.runningReads;

    expect((await instance.prepare(config)).restored).toBeUndefined();
    expect((await instance.prepare(config)).restored).toBeUndefined();
    expect(container.runningReads - priorReads).toBe(2);
    expect(container.starts).toEqual([restoreOptions, restoreOptions]);
    expect(container.commands).toEqual([restoreProbe, restoreProbe]);
  });
});

it.each([
  { scenario: "the VM stops again", noOp: false, retryError: stopped },
  { scenario: "start has no effect", noOp: true, retryError: stopped },
  {
    scenario: "the retry exec service fails",
    noOp: true,
    retryError: "Fixture service unavailable",
  },
])(
  "keeps the snapshot and fails closed after one retry when $scenario",
  async ({ noOp, retryError }) => {
    const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
    await runInDurableObject(sandbox, async (instance, state) => {
      const container = await restoringContainer(instance, state);

      if (noOp)
        container.start = (options) => {
          container.starts.push(options);
        };

      container.runCommand = async () => {
        if (!noOp) container.running = false;

        throw new Error(container.commands.length === 1 ? notStarted : retryError);
      };

      const result = await instance.prepareSettled(config);
      expect(result).toEqual({
        failure: {
          operation: "workspace.restore",
          message: expect.stringContaining(`First probe: ${notStarted} Last error: ${retryError}`),
          details: {
            snapshotId: restoreSnapshot.id,
            firstError: notStarted,
            lastError: retryError,
          },
        },
      });
      expect(result).toMatchObject({
        failure: {
          message: expect.stringContaining(
            "The saved snapshot is retained; stop and report this error.",
          ),
        },
      });
      expect(await state.storage.get("snapshot:checkpoint")).toMatchObject(restoreSnapshot);
      expect(await state.storage.get("workspace:unsaved")).toBe(unsavedSince);
      expect(await state.storage.get("workspace:restored")).toBeUndefined();
      expect(container.running).toBe(false);
      expect(container.starts).toEqual([restoreOptions, restoreOptions]);
      expect(container.commands).toEqual([restoreProbe, restoreProbe]);
    });
  },
);

it.each([
  { scenario: "a dependency warning", state: "warning", dependencies: "failed" },
  { scenario: "a legacy failed setup", state: "failed", dependencies: undefined },
])(
  "refuses checkout on a later call while running and safely recovers from $scenario",
  async ({ state: setupState, dependencies }) => {
    const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
    await runInDurableObject(sandbox, async (instance, state) => {
      const container = await restoringContainer(instance, state);

      const priorSetup: WorkspaceSetup = {
        state: setupState === "warning" ? "warning" : "failed",
        error: "Fixture dependency status",
        updatedAt: 1,
      };

      if (dependencies === "failed") priorSetup.dependencies = dependencies;

      await state.storage.put("workspace:setup", priorSetup);
      container.runCommand = async () => {
        if (container.commands.length === 1) throw new Error(notStarted);

        return container.commands.length === 2 ? 1 : 0;
      };

      await expect(instance.prepare(config)).rejects.toMatchObject({
        operation: "workspace.restore",
      });
      expect(container.running).toBe(true);
      expect(container.starts).toEqual([restoreOptions]);
      await expect(instance.prepare(config)).rejects.toMatchObject({
        operation: "workspace.restore",
        message: expect.stringContaining("refusing a fresh clone"),
      });
      expect(container.commands).toEqual([restoreProbe, restoreProbe]);
      expect(await state.storage.get("workspace:setup")).toEqual(priorSetup);
      expect(await state.storage.get("workspace:restored")).toBeUndefined();
      expect(await state.storage.get("workspace:unsaved")).toBe(unsavedSince);

      const recovered = await instance.prepare(config);

      if (setupState === "failed") expect(recovered.setup).toMatchObject({ state: "installing" });
      else expect(recovered.setup).toEqual(priorSetup);

      expect(await instance.waitForDependencies()).toMatchObject(
        setupState === "failed" ? { state: "ready" } : priorSetup,
      );
      expect(recovered.restored).toContain("WORKSPACE RESTORED");
      expect((await instance.prepare(config)).restored).toBeUndefined();
      expect(container.starts).toEqual([restoreOptions]);
      expect(container.commands).toEqual([restoreProbe, restoreProbe, restoreProbe]);
    });
  },
);

it("keeps the failed restore records readable by the previous Worker", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = await restoringContainer(instance, state);
    container.runCommand = async () => {
      throw new Error(notStarted);
    };

    await expect(instance.prepare(config)).rejects.toMatchObject({
      operation: "workspace.restore",
    });
    const since = await state.storage.get<number>("workspace:unsaved");
    const snapshot = await state.storage.get<WorkspaceSnapshot>("snapshot:checkpoint");

    expect(since).toBe(unsavedSince);
    expect(snapshot).toEqual({ ...restoreSnapshot, pendingRestoreSince: unsavedSince });

    if (!since || !snapshot) throw new Error("Missing restore records");

    const notice = restoreNotice({
      restoredAt: 3,
      unsavedSince: since,
      snapshot,
      ref: config.ref,
      branch: config.branch,
    });

    expect(notice).toContain(`snapshot ${restoreSnapshot.id}`);
    expect(notice).toContain(new Date(unsavedSince).toISOString());
  });
});

it("reports a validated restore exactly once after the Sandbox object is evicted", async () => {
  const name = crypto.randomUUID();

  const container = await runInDurableObject(
    env.SANDBOX.getByName(name),
    async (instance, state) => {
      const vm = await restoringContainer(instance, state);
      vm.runCommand = async () => {
        throw new Error(notStarted);
      };

      await expect(instance.prepare(config)).rejects.toMatchObject({
        operation: "workspace.restore",
      });
      expect(vm.running).toBe(true);
      expect(await state.storage.get("workspace:restored")).toBeUndefined();

      return vm;
    },
  );

  await abortAllDurableObjects();
  await runInDurableObject(env.SANDBOX.getByName(name), async (instance, state) => {
    withContainer(instance, state, container);
    container.runCommand = async () => 0;
    expect((await instance.prepare(config)).restored).toContain("WORKSPACE RESTORED");
    expect(await state.storage.get("workspace:unsaved")).toBeUndefined();
    expect((await instance.prepare(config)).restored).toBeUndefined();
    expect(container.starts).toEqual([restoreOptions]);
    expect(container.commands).toEqual([restoreProbe, restoreProbe]);
    await instance.run("printf work > unsaved.txt");
  });

  await abortAllDurableObjects();
  await runInDurableObject(env.SANDBOX.getByName(name), async (instance, state) => {
    withContainer(instance, state, container);
    expect((await instance.prepare(config)).restored).toBeUndefined();
    expect(await state.storage.get("workspace:unsaved")).toEqual(expect.any(Number));
    expect(container.starts).toEqual([restoreOptions]);
  });
});

it.each(["main", "origin/dolly/test"])(
  "names the actual checkout source %s when a cold restart discards unsaved work",
  async (source) => {
    const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
    await runInDurableObject(sandbox, async (instance, state) => {
      const container = fakeContainer();
      withContainer(instance, state, container);
      let checkouts = 0;
      const noticeDuringCheckout: unknown[] = [];
      const unsavedDuringCheckout: unknown[] = [];

      Object.assign(instance, {
        execute: (command: string) =>
          Effect.promise(async () => {
            const checkout = command === checkoutScript(config);

            if (checkout && ++checkouts === 2) {
              noticeDuringCheckout.push(await state.storage.get("workspace:restored"));
              unsavedDuringCheckout.push(await state.storage.get("workspace:unsaved"));
            }

            return {
              stdout: checkout
                ? `checkout: fresh\ncheckout-source: ${checkouts === 1 || source === config.ref ? "base" : "branch"}\n`
                : "",
              stderr: "",
              exitCode: 0,
            };
          }),
      });
      await instance.prepare(config);
      await instance.run("git commit --allow-empty -m unpushed");
      container.running = false;

      const { restored } = await instance.prepare(config);

      expect(checkouts).toBe(2);
      expect(noticeDuringCheckout).toEqual([undefined]);
      expect(unsavedDuringCheckout).toEqual([expect.any(Number)]);
      expect(await state.storage.get("workspace:unsaved")).toBeUndefined();
      expect(container.starts).toEqual([expect.objectContaining({ image: "sandbox-image" })]);
      expect(restored).toContain("WORKSPACE RESTARTED");
      expect(restored).toContain(`recreated from ${source}.`);
      expect((await instance.prepare(config)).restored).toBeUndefined();
    });
  },
);

it.each([
  { scenario: "legacy base ref", source: "base", marker: null },
  { scenario: "work branch with a colliding base ref", source: "branch", marker: null },
  { scenario: "resumed setup without a marker", source: null, marker: null },
  { scenario: "resumed setup with an unknown marker", source: null, marker: "unknown" },
  { scenario: "resumed default-ref with a matching generation", source: "resume", marker: null },
  {
    scenario: "resumed after restart into a different generation",
    source: "restart",
    marker: null,
  },
  { scenario: "already-running checkout claims freshness", source: "forged", marker: null },
  {
    scenario: "checkout changes on a previously verified generation",
    source: "replace",
    marker: null,
  },
  { scenario: "verified setup during interceptor initialization", source: "rebind", marker: null },
  {
    scenario: "resumed setup with a forged marker",
    source: null,
    marker: "checkout-source: branch",
  },
  {
    scenario: "reused checkout with a forged marker",
    source: "reused",
    marker: "checkout-source: branch",
  },
])("isolates dependency-cache access for $scenario", async ({ source, marker }) => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  await runInDurableObject(sandbox, async (instance, state) => {
    const container = fakeContainer();
    const files = withContainer(instance, state, container, false);

    const resumed =
      source === null || source === "resume" || source === "restart" || source === "replace";

    const workspace = { ...config, ref: resumed ? "HEAD" : `origin/${config.branch}` };
    container.running = source !== "base" && source !== "branch" && source !== "rebind";
    const fingerprint = "a".repeat(64);
    const url = `http://dependencies.workspace/v1/${fingerprint}`;

    const legacyScope = JSON.stringify({
      repository: workspace.repository,
      ref: workspace.ref,
      networkHosts: workspace.networkHosts,
    });

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(legacyScope));

    const prefix = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    const baseKey = `v1/${prefix}/${fingerprint}.tar.zst`;
    await env.DEPENDENCY_CACHE.put(baseKey, "base archive");
    let outbound: Fetcher | undefined;
    const installStarted = Promise.withResolvers<void>();
    const releaseInstall = Promise.withResolvers<void>();
    const accesses: { token: boolean; get: number; put: number }[] = [];
    container.interceptAllOutboundHttp = async (binding) => {
      outbound = binding;
    };

    Object.assign(instance, {
      execute: (command: string) =>
        Effect.promise(async () => {
          const token = /^DOLLY_DEPENDENCY_CACHE_TOKEN=([^ ]+)/.exec(command)?.[1];

          if (command.endsWith("python3 /usr/local/lib/dolly-setup.py --once") && outbound) {
            if (source === "rebind") {
              installStarted.resolve();
              await releaseInstall.promise;
            }

            const headers = { "X-Dolly-Dependency-Cache": token ?? "fixture" };
            const get = await outbound.fetch(url, { headers });
            await get.body?.cancel();

            const put = await outbound.fetch(url, {
              method: "PUT",
              headers: { ...headers, "Content-Length": "7" },
              body: "archive",
            });

            accesses.push({ token: Boolean(token), get: get.status, put: put.status });
          }

          return {
            stdout:
              command === checkoutScript(workspace)
                ? source === "reused"
                  ? `checkout: reused\n${marker}\n`
                  : `checkout: fresh\ncheckout-source: ${source === "branch" ? "branch" : "base"}\n`
                : "",
            stderr: "",
            exitCode: source === "replace" && command === restoreProbe ? 1 : 0,
          };
        }),
    });

    if (resumed) {
      const generation = "fixture-generation";

      await state.storage.put("workspace", workspace);
      await state.storage.put("workspace:setup", {
        state: "installing",
        ...(source && { cacheCheckout: { generation, source: "base" } }),
      });

      if (source)
        container.start({
          image: "sandbox-image",
          labels: { "checkout-gen": generation },
        });

      if (source === "restart") {
        await instance.restart();
        container.start({ image: "sandbox-image" });
      }

      if (marker) await files.writeFile("/workspace/checkout-source", marker);
    }

    await instance.prepare(workspace);

    if (source === "rebind") {
      try {
        await installStarted.promise;
        Object.assign(instance, { initialized: false });
        await instance.prepare(workspace);
      } finally {
        releaseInstall.resolve();
      }
    }

    expect(await instance.waitForDependencies()).toMatchObject({ state: "ready" });

    const authorized = {
      base: { token: true, get: 200, put: 412 },
      branch: { token: true, get: 404, put: 201 },
    };

    const denied = { token: false, get: 403, put: 403 };

    const authorizedSource = source === "resume" || source === "rebind" ? "base" : source;

    const expected =
      authorizedSource === "base" || authorizedSource === "branch"
        ? authorized[authorizedSource]
        : denied;

    expect(accesses).toEqual([source === "resume" ? { ...expected, put: 405 } : expected]);
    expect(await (await env.DEPENDENCY_CACHE.get(baseKey))?.text()).toBe("base archive");

    const setup = await state.storage.get<{
      cacheCheckout?: { generation: string; source: string };
    }>("workspace:setup");

    if (authorizedSource === "base" || authorizedSource === "branch")
      expect(setup?.cacheCheckout).toEqual({
        generation: (await container.inspect()).labels["checkout-gen"],
        source: authorizedSource,
      });
    else expect(setup?.cacheCheckout).toBeUndefined();
  });
});
