import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../container/setup.py", import.meta.url));

/** npx's argv from container/dolly-npx: started from /, re-entering the caller's directory. */
const launched = (npx, directory) => {
  const split = npx.indexOf("--") + 1;

  return [
    ...npx.slice(0, split),
    "sh",
    "-c",
    'cd "$0" && exec "$@"',
    directory,
    ...npx.slice(split),
  ];
};

function assertInstall(output, expected, root) {
  const actual = JSON.parse(readFileSync(output, "utf8"));

  if (expected.includes("pnpm")) {
    const guard = actual.indexOf(root) + 1;
    assert.deepEqual(actual.splice(guard, 3), ["sh", "-c", ': > "$0" && exec "$@"']);
    assert.match(actual.splice(guard, 1)[0], /\/started$/);
  }

  assert.deepEqual(actual, launched(expected, root));
}

for (const [manager, lockfile, expected] of [
  [
    "pnpm@12.16.0",
    "pnpm-lock.yaml",
    ["--yes", "--package=pnpm@12.16.0", "--", "pnpm", "install", "--frozen-lockfile"],
  ],
  [
    "yarn@4.0.0",
    "yarn.lock",
    ["--yes", "--package=@yarnpkg/cli-dist@4.0.0", "--", "yarn", "install"],
  ],
  ["yarn@1.22.22", "yarn.lock", ["--yes", "--package=yarn@1.22.22", "--", "yarn", "install"]],
  ["npm@11.0.0", "package-lock.json", ["--yes", "--package=npm@11.0.0", "--", "npm", "ci"]],
]) {
  test(`runs repository setup then the declared ${manager} installer`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dolly-setup-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents/setup"), "printf setup > hook-ran\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: manager }));
    writeFileSync(join(root, lockfile), "");
    const output = join(root, "install.json");
    const shims = join(root, "shims");
    mkdirSync(shims);

    for (const executable of ["npx", "npm"])
      writeFileSync(
        join(root, executable),
        `#!${process.execPath}
const fs = require("node:fs");
// npm must not see the checkout's package.json, whose devEngines could veto it.
if (process.cwd() !== "/") process.exit(7);
if (!fs.existsSync(process.env.SETUP_ROOT + "/hook-ran")) process.exit(8);
fs.writeFileSync(process.env.SETUP_RESULT, JSON.stringify(process.argv.slice(2)));
`,
        { mode: 0o755 },
      );

    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        SETUP_RESULT: output,
        SETUP_ROOT: root,
        DOLLY_SHIM_DIR: shims,
      },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    assertInstall(output, expected, root);

    // Later shells run the same pinned release through the PATH shim.
    const name = manager.split("@")[0];
    const shim = join(shims, name);
    assert.equal(statSync(shim).mode & 0o111, 0o111);

    const shimmed = spawnSync(shim, ["add", "it's"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        SETUP_RESULT: output,
        SETUP_ROOT: root,
      },
      encoding: "utf8",
    });

    assert.equal(shimmed.status, 0, shimmed.stderr);
    assert.deepEqual(
      JSON.parse(readFileSync(output, "utf8")),
      launched([...expected.slice(0, 4), "add", "it's"], root),
    );
  });
}

for (const [name, hook, mode, reported] of [
  ["fails", "exit 9\n", 0o644, /- \.agents\/setup exited 9/],
  ["cannot start", "#!/missing/interpreter\n", 0o755, /- \.agents\/setup could not start:/],
]) {
  test(`reports a repository hook that ${name} and still installs dependencies`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "dolly-setup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents/setup"), hook, { mode });
    writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "npm@11.0.0" }));
    // npx runs from /: record the install in the fixture.
    writeFileSync(join(root, "npx"), '#!/bin/sh\ntouch "$SETUP_ROOT/installed"\n', { mode: 0o755 });
    const shims = join(root, "shims");
    mkdirSync(shims);

    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        SETUP_ROOT: root,
        DOLLY_SHIM_DIR: shims,
      },
      encoding: "utf8",
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Setup finished with problems:/);
    assert.match(result.stderr, reported);
    assert.ok(statSync(join(root, "installed")).isFile());
  });
}

test("installs from a manifest the repository hook writes", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dolly-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".agents"));
  writeFileSync(
    join(root, ".agents/setup"),
    `printf '%s' '{"packageManager":"npm@11.0.0"}' > package.json\ntouch package-lock.json\n`,
  );
  const output = join(root, "install.json");
  writeFileSync(
    join(root, "npx"),
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(process.env.SETUP_RESULT, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 },
  );
  const shims = join(root, "shims");
  mkdirSync(shims);

  const result = spawnSync("python3", [script], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      SETUP_RESULT: output,
      DOLLY_SHIM_DIR: shims,
    },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(output, "utf8")),
    launched(["--yes", "--package=npm@11.0.0", "--", "npm", "ci"], root),
  );
});

test("pins an undeclared pnpm shim to the release npx resolves", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dolly-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "pnpm-lock.yaml"), "");
  writeFileSync(
    join(root, "npx"),
    `#!/bin/sh\nfor last; do :; done\n[ "$last" = --version ] && echo 10.2.3\nexit 0\n`,
    { mode: 0o755 },
  );
  const shims = join(root, "shims");
  mkdirSync(shims);

  const result = spawnSync("python3", [script], {
    cwd: root,
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, DOLLY_SHIM_DIR: shims },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(shims, "pnpm"), "utf8"), /--package=pnpm@10\.2\.3 -- pnpm "\$@"/);
});

test("keeps installing when the shim directory is not writable", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dolly-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@10.2.3" }));
  // npx runs from /: record the install in the fixture.
  writeFileSync(join(root, "npx"), '#!/bin/sh\ntouch "$SETUP_ROOT/installed"\n', { mode: 0o755 });

  const result = spawnSync("python3", [script], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      SETUP_ROOT: root,
      DOLLY_SHIM_DIR: join(root, "missing"),
    },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not add pnpm to PATH/);
  assert.ok(statSync(join(root, "installed")).isFile());
});

// The registry's releases for `npm view`, so yarn ranges resolve without the network.
const published = {
  yarn: ["1.22.21", "1.22.22"],
  "@yarnpkg/cli-dist": ["4.0.0", "4.19.0"],
};

const realNpm = spawnSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).stdout.trim();

/** A fake npm on PATH: answers `view` from {@link published}, passes anything else to npm. */
function fakeNpm(root) {
  writeFileSync(
    join(root, "npm"),
    `#!${process.execPath}
const [command, spec] = process.argv.slice(2);
if (command !== "view") {
  const { status } = require("node:child_process").spawnSync(${JSON.stringify(realNpm)}, process.argv.slice(2), { stdio: "inherit" });
  process.exit(status ?? 1);
}
const at = spec.lastIndexOf("@");
const semver = require(${JSON.stringify(join(realpathSync(realNpm), "../../node_modules/semver"))});
const matching = (${JSON.stringify(published)}[spec.slice(0, at)] ?? []).filter((v) => semver.satisfies(v, spec.slice(at + 1)));
if (!matching.length) { console.error("npm error code E404"); process.exit(1); }
console.log(JSON.stringify(matching.length === 1 ? matching[0] : matching));
`,
    { mode: 0o755 },
  );
}

for (const [name, manifest, lockfiles, expected] of [
  [
    "a devEngines.packageManager object",
    { devEngines: { packageManager: { name: "pnpm", version: "12.20.0", onFail: "error" } } },
    ["pnpm-lock.yaml"],
    ["--yes", "--package=pnpm@12.20.0", "--", "pnpm", "install", "--frozen-lockfile"],
  ],
  [
    "the locked entry of a devEngines.packageManager list",
    {
      devEngines: {
        packageManager: [
          { name: "npm", version: "11.0.0" },
          { name: "yarn", version: "^4.1.0" },
        ],
      },
    },
    ["yarn.lock"],
    ["--yes", "--package=@yarnpkg/cli-dist@4.19.0", "--", "yarn", "install"],
  ],
  [
    "a devEngines yarn range bounding Classic",
    { devEngines: { packageManager: { name: "yarn", version: "<2" } } },
    ["yarn.lock"],
    ["--yes", "--package=yarn@1.22.22", "--", "yarn", "install"],
  ],
  [
    "packageManager over devEngines.packageManager",
    {
      packageManager: "pnpm@10.2.3",
      devEngines: { packageManager: { name: "pnpm", version: "12.20.0" } },
    },
    ["pnpm-lock.yaml"],
    ["--yes", "--package=pnpm@10.2.3", "--", "pnpm", "install", "--frozen-lockfile"],
  ],
  [
    "a devEngines.packageManager without a version",
    { devEngines: { packageManager: { name: "pnpm" } } },
    [],
    ["--yes", "--package=pnpm@latest", "--", "pnpm", "install"],
  ],
]) {
  test(`installs with ${name}`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dolly-setup-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest));

    for (const lockfile of lockfiles) writeFileSync(join(root, lockfile), "");

    const output = join(root, "install.json");
    // Answer the shim's --version probe; record the install.
    writeFileSync(
      join(root, "npx"),
      `#!${process.execPath}
if (process.argv.at(-1) === "--version") console.log("12.20.0");
else require("node:fs").writeFileSync(process.env.SETUP_RESULT, JSON.stringify(process.argv.slice(2)));
`,
      { mode: 0o755 },
    );
    fakeNpm(root);
    const shims = join(root, "shims");
    mkdirSync(shims);

    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        SETUP_RESULT: output,
        DOLLY_SHIM_DIR: shims,
      },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    assertInstall(output, expected, root);
  });
}

for (const version of ["file:../pnpm", "10.2.3.tgz", "latest"]) {
  test(`rejects a devEngines.packageManager version ${version}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "dolly-setup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ devEngines: { packageManager: { name: "pnpm", version } } }),
    );
    writeFileSync(join(root, "npx"), '#!/bin/sh\ntouch "$SETUP_ROOT/installed"\n', { mode: 0o755 });

    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        SETUP_ROOT: root,
        DOLLY_SHIM_DIR: root,
      },
      encoding: "utf8",
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /devEngines\.packageManager version must be a version or range/);
    assert.throws(() => statSync(join(root, "installed")));
  });
}

test("keeps the checkout's .npmrc for npm, out of reach of its devEngines", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dolly-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ devEngines: { packageManager: { name: "pnpm", version: "12.20.0" } } }),
  );
  writeFileSync(join(root, ".npmrc"), "registry=http://registry.invalid/\n");
  mkdirSync(join(root, "nested"));
  const launcher = fileURLToPath(new URL("../container/dolly-npx", import.meta.url));
  const env = { ...process.env, XDG_CACHE_HOME: join(root, "cache") };

  // Real npm: run in the checkout it refuses outright.
  const vetoed = spawnSync(realNpm, ["config", "get", "registry"], {
    cwd: root,
    env,
    encoding: "utf8",
  });

  assert.notEqual(vetoed.status, 0);
  assert.match(vetoed.stderr, /EBADDEVENGINES/);

  for (const cwd of [root, join(root, "nested")]) {
    const registry = spawnSync(launcher, ["--npm", "config", "get", "registry"], {
      cwd,
      env,
      encoding: "utf8",
    });

    assert.equal(registry.status, 0, registry.stderr);
    assert.equal(registry.stdout, "http://registry.invalid/\n");
  }
});

/** An npx that fails `times` calls (printing `error` when it does) and then behaves normally. */
function failingNpx(root, times, error) {
  writeFileSync(
    join(root, "npx"),
    `#!${process.execPath}
const fs = require("node:fs");
const count = Number(fs.existsSync(process.env.SETUP_ROOT + "/npx-calls")
  ? fs.readFileSync(process.env.SETUP_ROOT + "/npx-calls", "utf8")
  : 0) + 1;
fs.writeFileSync(process.env.SETUP_ROOT + "/npx-calls", String(count));
if (count <= ${times}) {
  ${error ? `console.error(${JSON.stringify(error)});` : ""}
  process.exit(1);
}
if (process.argv.at(-1) === "--version") console.log("12.16.0");
else fs.writeFileSync(process.env.SETUP_RESULT, JSON.stringify(process.argv.slice(2)));
`,
    { mode: 0o755 },
  );
}

/** A pnpm checkout whose install would run `--frozen-lockfile`, as setup builds it. */
function pnpmCheckout(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dolly-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@12.16.0" }));
  writeFileSync(join(root, "pnpm-lock.yaml"), "");
  const shims = join(root, "shims");
  mkdirSync(shims);

  return { root, shims, output: join(root, "install.json") };
}

test("retries once without npx's cache when a fetch fails, keeping the real error", (t) => {
  const { root, shims, output } = pnpmCheckout(t);
  // A fetch that failed leaves a half-written entry behind, which the retry must not reuse.
  mkdirSync(join(root, "npm-cache", "_npx", "half-written"), { recursive: true });
  writeFileSync(join(root, ".npmrc"), `cache=${join(root, "npm-cache")}\n`);
  failingNpx(root, 1, "npm error code EJSONPARSE\nnpm error Unexpected end of JSON input");

  const result = spawnSync("python3", [script], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      HOME: root,
      npm_config_cache: "",
      SETUP_ROOT: root,
      SETUP_RESULT: output,
      DOLLY_SHIM_DIR: shims,
    },
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(root, "npx-calls"), "utf8"), "2");
  assertInstall(
    output,
    ["--yes", "--package=pnpm@12.16.0", "--", "pnpm", "install", "--frozen-lockfile"],
    root,
  );
  assert.match(result.stderr, /npm error code EJSONPARSE/);
  assert.match(result.stderr, /clearing npx cache and retrying once/);
  assert.throws(() => statSync(join(root, "npm-cache", "_npx")));
});

for (const manager of ["pnpm@12.16.0", "yarn@1.22.22"]) {
  test(`does not replay a failing ${manager} repository install`, (t) => {
    const { root, shims } = pnpmCheckout(t);
    const name = manager.split("@")[0];
    writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: manager }));
    writeFileSync(
      join(root, "npx"),
      '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(root, name),
      "#!/bin/sh\necho install >> calls\necho lifecycle-failed >&2\nexit 7\n",
      { mode: 0o755 },
    );

    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        npm_config_cache: join(root, "npm-cache"),
        PATH: `${root}:${process.env.PATH}`,
        DOLLY_SHIM_DIR: shims,
      },
      encoding: "utf8",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /exited 7: lifecycle-failed/);
    assert.doesNotMatch(result.stderr, /retrying/);
    assert.equal(readFileSync(join(root, "calls"), "utf8"), "install\n");
  });
}

test("reports both bootstrap failures and npm's tarball error", (t) => {
  const { root, shims } = pnpmCheckout(t);
  failingNpx(root, 9, "EAI_AGAIN (fake npx)");
  writeFileSync(join(root, ".npmrc"), "registry=http://127.0.0.1:1/\nfetch-retries=0\n");

  const result = spawnSync("python3", [script], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      XDG_CACHE_HOME: join(root, "cache"),
      npm_config_cache: join(root, "npm-cache"),
      PATH: `${root}:${process.env.PATH}`,
      SETUP_ROOT: root,
      DOLLY_SHIM_DIR: shims,
    },
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /pnpm bootstrap exited 1: EAI_AGAIN/);
  assert.match(result.stderr, /pnpm bootstrap retry exited 1: EAI_AGAIN/);
  assert.match(result.stderr, /pnpm tarball exited 1:/);
  assert.match(result.stderr, /ECONNREFUSED/);
  assert.match(result.stderr, /127\.0\.0\.1:1\/pnpm\/-\/pnpm-12\.16\.0\.tgz/);
});

test("returns the installer's status while a background child still holds stderr", (t) => {
  const { root, shims } = pnpmCheckout(t);
  writeFileSync(join(root, "package.json"), "{}");
  rmSync(join(root, "pnpm-lock.yaml"));
  // Block the descendant on a private FIFO, not a race against a short sleep.
  // Its stdout must not keep the test runner's spawnSync pipe open either.
  assert.equal(spawnSync("mkfifo", [join(root, "hold")]).status, 0);
  writeFileSync(
    join(root, "npm"),
    "#!/bin/sh\ncat hold >/dev/null &\necho $! > child.pid\necho install-failed >&2\nexit 9\n",
    { mode: 0o755 },
  );

  try {
    const result = spawnSync("python3", [script], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        HOME: root,
        DOLLY_SHIM_DIR: shims,
      },
      timeout: 5000,
      encoding: "utf8",
    });

    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /exited 9: install-failed/);
    process.kill(Number(readFileSync(join(root, "child.pid"), "utf8")), 0);
  } finally {
    process.kill(Number(readFileSync(join(root, "child.pid"), "utf8")), "SIGTERM");
  }
});
