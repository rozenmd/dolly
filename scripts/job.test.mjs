import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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

function liveProcess(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

    return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
    throw error;
  }
}

function killDescendant({ pid }) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

test("stop ends the whole process group and records it as stopped", linux, async () => {
  const directory = join(root, "stopped");

  const child = spawn("python3", ["-I", script, "run", directory, "60"], {
    env: env('sleep 100 & first=$!; sleep 100 & second=$!; echo "$first $second"; wait'),
    stdio: ["ignore", "pipe", "inherit"],
  });

  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const descendants = [];
  const alive = ({ pid, start }) => liveProcess(pid) === start;

  try {
    const [ready] = await once(lines, "line", { signal: AbortSignal.timeout(5000) });
    assert.match(ready, /^[1-9]\d* [1-9]\d*$/);

    for (const pid of ready.split(" ").map(Number)) {
      const start = liveProcess(pid);
      assert.ok(start, `descendant ${pid} is alive before stop`);
      descendants.push({ pid, start });
    }

    assert.equal(status(directory).state, "running");

    const stop = spawnSync("python3", ["-I", script, "stop", directory], { encoding: "utf8" });
    assert.equal(stop.stdout.trim(), "stopping");
    await exited;

    for (let tries = 0; tries < 20 && descendants.some(alive); tries++) await sleep(50);
    assert.deepEqual(descendants.filter(alive), [], "no job descendants are left running");
    const outcome = status(directory);
    assert.equal(outcome.state, "exited");
    assert.equal(outcome.stopped, true);
    assert.equal(outcome.stopSignalMatched, true);
    assert.equal(outcome.exitCode, 143);
  } finally {
    lines.close();
    child.kill("SIGTERM");
    descendants.filter(alive).forEach(killDescendant);
  }
});

test("a TERM-resistant job reports a matching stop signal after KILL", linux, async () => {
  const directory = join(root, "kill-stopped");

  const child = spawn("python3", ["-I", script, "run", directory, "60"], {
    env: env("trap '' TERM; echo ready; exec sleep 100"),
    stdio: ["ignore", "pipe", "inherit"],
  });

  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });

  try {
    assert.deepEqual(await once(lines, "line", { signal: AbortSignal.timeout(5000) }), ["ready"]);
    const stop = spawnSync("python3", ["-I", script, "stop", directory], { encoding: "utf8" });
    assert.equal(stop.stdout.trim(), "stopping");
    await exited;
    const outcome = status(directory);
    assert.equal(outcome.exitCode, 137);
    assert.equal(outcome.stopSignalMatched, true);
  } finally {
    lines.close();
    child.kill("SIGTERM");
  }
});

test("a late stop does not report a matching stop signal for a natural exit of 143", linux, () => {
  const directory = join(root, "already-exited");

  const result = spawnSync("python3", ["-I", script, "run", directory, "60"], {
    env: env("exit 143"),
  });

  assert.equal(result.status, 143);
  const stop = spawnSync("python3", ["-I", script, "stop", directory], { encoding: "utf8" });
  assert.equal(stop.stdout.trim(), "not running");
  assert.equal(status(directory).stopSignalMatched, undefined);
});

test("a command past its deadline is stopped and marked timed out", linux, () => {
  const directory = join(root, "deadline");

  const result = spawnSync("python3", ["-I", script, "run", directory, "1"], {
    encoding: "utf8",
    env: env("echo started; sleep 100"),
    timeout: 15_000,
  });

  assert.equal(result.status, 143);
  assert.equal(status(directory).stopSignalMatched, undefined);
  assert.deepEqual(
    (({ state, timedOut, stdout }) => ({ state, timedOut, stdout }))(status(directory)),
    { state: "exited", timedOut: true, stdout: "started\n" },
  );
});

test("a job whose supervisor is gone is lost, and an unknown one is missing", linux, () => {
  const directory = join(root, "lost");
  spawnSync("mkdir", ["-p", directory]);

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
