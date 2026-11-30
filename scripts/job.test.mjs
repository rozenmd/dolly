import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";

const script = fileURLToPath(new URL("../container/job.py", import.meta.url));
const linux = { skip: process.platform !== "linux" };
const home = mkdtempSync(join(tmpdir(), "dolly-job-home-"));
const root = mkdtempSync(join(tmpdir(), "dolly-jobs-"));
const env = (command) => ({ ...process.env, HOME: home, DOLLY_COMMAND: command });

const { SHELL_JOB_STATUS_MAX_BYTES, SHELL_JOB_TAIL_BYTES } = await import("../src/shell-job.ts");

const statusText = (directory, limit = 100, extra = {}) =>
  spawnSync("python3", ["-I", script, "status", directory, String(limit)], {
    encoding: "utf8",
    env: { ...process.env, ...extra },
  }).stdout;

const status = (directory) => JSON.parse(statusText(directory));

/** Wait for a running job to settle, as the Worker's notification task does. */
async function settled(directory) {
  for (let tries = 0; tries < 100; tries++) {
    const current = status(directory);

    if (current.state !== "running") return current;
    await sleep(100);
  }

  throw new Error(`${directory} never settled`);
}

test(
  "an attached command forwards its output and exit code, and records its outcome",
  linux,
  () => {
    const directory = join(root, "attached");

    const result = spawnSync("python3", ["-I", script, "run", directory, "60"], {
      encoding: "utf8",
      env: env("printf out; printf err >&2; exit 3"),
    });

    assert.equal(result.status, 3);
    assert.equal(result.stdout, "out");
    assert.equal(result.stderr, "err");
    // Kept even while attached: a detach can race the exit, and the Worker removes it after use.
    assert.deepEqual(
      (({ state, exitCode, stdout, stderr }) => ({ state, exitCode, stdout, stderr }))(
        status(directory),
      ),
      { state: "exited", exitCode: 3, stdout: "out", stderr: "err" },
    );
  },
);

test(
  "a detached command keeps running with its output in files, even if nobody reads",
  linux,
  async () => {
    const directory = join(root, "detached");

    // The caller stops reading at once: without detaching, the command would block on a full pipe.
    const child = spawn("python3", ["-I", script, "run", directory, "60"], {
      env: env("for i in $(seq 1 100000); do echo line$i; done; echo finished >&2; exit 5"),
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.pause();
    await sleep(300);
    assert.equal(status(directory).state, "running");

    child.kill("SIGUSR1");
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 5);

    const outcome = await settled(directory);
    assert.equal(outcome.state, "exited");
    assert.equal(outcome.exitCode, 5);
    assert.match(outcome.stdout, /line100000\n$/);
    assert.match(outcome.stdout, /^\[\d+ earlier bytes omitted\]/);
    assert.equal(outcome.stderr, "finished\n");
  },
);

test("stop ends the whole process group and records it as stopped", linux, async () => {
  const directory = join(root, "stopped");

  const child = spawn("python3", ["-I", script, "run", directory, "60"], {
    env: env("sleep 100 & sleep 100; wait"),
    stdio: "ignore",
  });

  await sleep(300);
  assert.equal(status(directory).state, "running");

  const stop = spawnSync("python3", ["-I", script, "stop", directory], { encoding: "utf8" });
  assert.equal(stop.stdout.trim(), "stopping");
  await new Promise((resolve) => child.on("exit", resolve));

  const outcome = status(directory);
  assert.equal(outcome.state, "exited");
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.exitCode, 143);
});

test("a command past its deadline is stopped and marked timed out", linux, () => {
  const directory = join(root, "deadline");

  const result = spawnSync("python3", ["-I", script, "run", directory, "1"], {
    encoding: "utf8",
    env: env("echo started; sleep 100"),
    timeout: 15_000,
  });

  assert.equal(result.status, 143);
  assert.deepEqual(
    (({ state, timedOut, stdout }) => ({ state, timedOut, stdout }))(status(directory)),
    { state: "exited", timedOut: true, stdout: "started\n" },
  );
});

test("a job whose supervisor is gone is lost, and an unknown one is missing", linux, () => {
  const directory = join(root, "lost");
  spawnSync("mkdir", ["-p", directory]);
  // As after a container was replaced: another boot, a supervisor that no longer exists.
  writeFileSync(
    join(directory, "meta.json"),
    JSON.stringify({ supervisorPid: 1, supervisorStart: -1, bootId: "elsewhere", startedAt: 1 }),
  );

  assert.equal(status(directory).state, "lost");
  assert.equal(status(join(root, "never")).state, "missing");
});

test(
  "a status report of escape-heavy output on both streams fits what the Worker reads",
  linux,
  () => {
    const directory = join(root, "escaped");
    const nuls = `head -c ${SHELL_JOB_TAIL_BYTES} /dev/zero`;

    spawnSync("python3", ["-I", script, "run", directory, "60"], {
      env: env(`${nuls}; ${nuls} >&2; exit 2`),
    });

    const text = statusText(directory, SHELL_JOB_TAIL_BYTES);
    assert.ok(Buffer.byteLength(text) > 6 * SHELL_JOB_TAIL_BYTES, "both tails are escape-heavy");
    assert.ok(
      Buffer.byteLength(text) <= SHELL_JOB_STATUS_MAX_BYTES,
      `${Buffer.byteLength(text)} bytes`,
    );
    assert.equal(JSON.parse(text).exitCode, 2);
  },
);

test("a stream past the log cap still reports its real end", linux, () => {
  const directory = join(root, "capped");
  const cap = { DOLLY_JOB_MAX_LOG_BYTES: "1000" };

  spawnSync("python3", ["-I", script, "run", directory, "60"], {
    env: {
      ...env("head -c 5000 /dev/zero | tr '\\0' x; echo; echo FINAL TEST SUMMARY; exit 3"),
      ...cap,
    },
  });

  const outcome = JSON.parse(statusText(directory, 100, cap));
  assert.equal(outcome.exitCode, 3);
  assert.match(outcome.stdout, /FINAL TEST SUMMARY\n$/);
  assert.match(outcome.stdout, /^\[\d+ earlier bytes omitted; the log file keeps only the first/);
});
