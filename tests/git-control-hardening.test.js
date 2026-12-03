import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { buildTrustedGitEnv, gitIndexHasGitlinks, runTrustedGit, trustedGitArgs } from "../lib/git-control.js";
import { getTrustedGitExecutable, GIT_EXECUTABLE_ENV, isGitExecutable } from "../lib/git-executable.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createStateDatabase } from "../lib/state/database.js";
import { createWorktreeRuntime } from "../lib/worktrees.js";
import { isolatedRunnerEnvironment } from "./isolated-runner-checks.js";

const { root, env } = await isolatedRunnerEnvironment();
for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
Object.assign(process.env, env);
process.argv.push("--self-test");
const { __selfTest: { internals: bridge } } = await import("../server.js");
after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

async function git(cwd, ...args) {
  return promisify(execFile)("git", args, { cwd, env });
}

async function repository(name) {
  const cwd = path.join(root, name);
  await mkdir(cwd);
  await git(cwd, "init", "-q");
  await git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-q", "--allow-empty", "-m", "baseline");
  return cwd;
}

test("early root discovery, index inspection and CLI Git use the same absolute executable", async () => {
  const cwd = await repository("selected-git");
  const executable = getTrustedGitExecutable();
  const calls = [];
  const execute = promisify(execFile);
  const recordExecution = (file, args, options) => {
    calls.push({ file, args });
    return execute(file, args, options);
  };
  const { runCommand } = createCommandRuntime({
    execFileAsync: recordExecution, isGitExecutable, gitCommandAdmission: () => null,
    buildTrustedGitEnv, trustedGitArgs,
  });
  const database = createStateDatabase({ runCommand });
  const resolved = await database.resolveProjectGitRoot(cwd);
  assert.equal(resolved.ok, true, resolved.error);
  assert.ok(calls[0].args.includes("--show-toplevel"));

  const gitDir = path.join(cwd, ".git");
  assert.equal(await gitIndexHasGitlinks(gitDir, buildTrustedGitEnv({ GIT_DIR: gitDir }), {
    spawnProcess: (file, args, options) => {
      calls.push({ file, args });
      return spawn(file, args, options);
    },
  }), false);
  assert.equal(calls[1].args[0], "ls-files");

  const cli = await runTrustedGit(["--version"], cwd, 15_000, null, { execFile: recordExecution });
  assert.match(cli.stdout, /^git version /);
  assert.equal(calls.length, 3);
  assert.ok(path.isAbsolute(executable));
  assert.deepEqual(calls.map(call => call.file), [executable, executable, executable]);
});

test("Windows Git selection is independent of working directory and implicit search policy", {
  skip: process.platform !== "win32",
}, async () => {
  const primary = await repository("selected-primary");
  const linked = path.join(root, "selected linked");
  await git(primary, "worktree", "add", "-q", "--detach", linked);
  const getPath = `import { getTrustedGitExecutable } from ${JSON.stringify(new URL("../lib/git-executable.js", import.meta.url).href)};
    process.stdout.write(getTrustedGitExecutable());`;
  const execute = promisify(execFile);
  for (const [cwd, disableCurrentDirectoryLookup] of [[primary, false], [linked, true]]) {
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^(?:PATH|NoDefaultCurrentDirectoryInExePath)$/i.test(key)));
    childEnv.Path = root;
    if (disableCurrentDirectoryLookup) childEnv.NoDefaultCurrentDirectoryInExePath = "1";
    const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", getPath], {
      cwd, env: childEnv, timeout: 15_000, windowsHide: true,
    });
    assert.equal(stdout, getTrustedGitExecutable());
  }
});

test("a client entry can select Git before the first launch, and an unavailable path stops dispatch", async () => {
  const url = new URL("../lib/git-control.js", import.meta.url).href;
  const missing = path.join(root, process.platform === "win32" ? "missing.exe" : "missing");
  const code = `import { runTrustedGit } from ${JSON.stringify(url)};
    process.env[${JSON.stringify(GIT_EXECUTABLE_ENV)}] = process.argv[1];
    const result = await runTrustedGit(["--version"], process.cwd(), 1000, null,
      { execFile: () => { throw new Error("unexpected execution"); } });
    process.stdout.write(JSON.stringify(result));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, missing],
    { cwd: root, env, timeout: 15_000 });
  const result = JSON.parse(stdout);
  assert.equal(result.exitCode, "git_executable_unavailable");
  assert.match(result.stderr, /must name an existing, absolute Git executable/);
});

test("checkpoint rejects the control surface before requesting a status listing", async () => {
  const denied = { ok: false, errorType: "git_repository_config_unsafe" };
  const runtime = createWorktreeRuntime({
    CONFIG: {}, buildValidationEnv: () => ({}),
    inspectRepositoryGitControlSurface: async () => denied,
    runCommand: () => assert.fail("status was requested before control admission"),
  });
  assert.equal(await runtime.inspectSourceCheckpointState(root), denied);
});

for (const [mode, lockType] of [["write", "write"], ["off", "write"], ["off", "read"]]) {
  test(`job readiness checks Git controls in mode ${mode} for a ${lockType} job`, async () => {
    const cwd = await repository(`readiness-${mode}-${lockType}`);
    // An inert boolean key exercises the filter policy without installing any program.
    await git(cwd, "config", "filter.fixture.required", "false");
    const result = await bridge.verifyJobWorkspaceReadiness({ cwd }, { lockType }, mode);
    assert.equal(result.errorType, "git_repository_config_unsafe");
    assert.deepEqual(result.unsafeKeys, ["filter.fixture.required"]);
  });
}

test("direct Git content reads repeat admission when repository configuration changes", async () => {
  const cwd = await repository("read-guard");
  const args = ["--no-optional-locks", "status", "--porcelain=v1", "-z"];
  assert.equal((await bridge.runCommand("git", args, cwd)).exitCode, 0);
  await git(cwd, "config", "filter.fixture.required", "false");
  assert.equal((await bridge.runCommand("git", args, cwd)).errorType, "git_repository_config_unsafe");
});

for (const linked of [false, true]) {
  test(`per-worktree settings and fingerprints cover the ${linked ? "linked" : "primary"} checkout`, async () => {
    const repo = await repository(`worktree-${linked}`);
    const cwd = linked ? path.join(root, "linked-checkout") : repo;
    await git(repo, "config", "extensions.worktreeConfig", "true");
    if (linked) await git(repo, "worktree", "add", "-q", "--detach", cwd);
    const subdir = path.join(cwd, "sub");
    await mkdir(subdir);
    const before = await bridge.gitControlSurfaceFingerprint(cwd);
    await git(cwd, "config", "--worktree", "core.sparseCheckoutCone", "true");
    assert.equal((await bridge.inspectRepositoryGitControlSurface(subdir)).ok, true);
    const after = await bridge.gitControlSurfaceFingerprint(subdir);
    assert.equal(after.ok, true);
    assert.deepEqual(bridge.gitControlSurfaceChanges(before, after), ["gitdir/config.worktree"]);
    await git(cwd, "config", "--worktree", "filter.fixture.required", "false");
    const denied = await bridge.inspectRepositoryGitControlSurface(subdir);
    assert.equal(denied.errorType, "git_repository_config_unsafe");
    assert.deepEqual(denied.unsafeKeys, ["filter.fixture.required"]);
    const readiness = await bridge.verifyJobWorkspaceReadiness({ cwd }, { lockType: "read" }, "off");
    assert.equal(readiness.errorType, denied.errorType);
    if (linked) assert.equal((await bridge.inspectRepositoryGitControlSurface(repo)).ok, true);
  });
}

test("fsmonitor checks all per-worktree values and accepts builtin boolean settings", async () => {
  const cwd = await repository("monitor");
  await git(cwd, "config", "extensions.worktreeConfig", "true");
  await git(cwd, "config", "--worktree", "core.fsmonitor", "true");
  assert.equal((await bridge.inspectRepositoryGitControlSurface(cwd)).ok, true);
  await git(cwd, "config", "--worktree", "--add", "core.fsmonitor", "private-fixture-setting");
  const denied = await bridge.inspectRepositoryGitControlSurface(cwd);
  assert.deepEqual(denied.unsafeKeys, ["core.fsmonitor"]);
  assert.ok(!JSON.stringify(denied).includes("private-fixture-setting"));
});

test("worktree include directives fail closed without echoing a private path", async () => {
  const cwd = await repository("include");
  await git(cwd, "config", "extensions.worktreeConfig", "true");
  const filename = path.join(root, "private-fixture-config");
  await writeFile(filename, "[fixture]\nkey = harmless\n");
  await git(cwd, "config", "--worktree", "include.path", filename);
  const result = await bridge.inspectRepositoryGitControlSurface(cwd);
  assert.deepEqual(result.unsafeKeys, ["include.path"]);
  assert.ok(!JSON.stringify(result).includes(filename));
});


test("a symlinked per-worktree config fingerprints the bytes Git reads", async t => {
  const cwd = await repository("linked-config-file");
  await git(cwd, "config", "extensions.worktreeConfig", "true");
  const file = path.join(root, "fixture-worktree-settings");
  await writeFile(file, "[fixture]\nmode = first\n");
  try {
    await symlink(file, path.join(cwd, ".git", "config.worktree"), "file");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    return t.skip("this account cannot create Windows file symlinks");
  }
  const before = await bridge.gitControlSurfaceFingerprint(cwd);
  await writeFile(file, "[fixture]\nmode = second\n");
  const after = await bridge.gitControlSurfaceFingerprint(cwd);
  assert.deepEqual(bridge.gitControlSurfaceChanges(before, after), ["gitdir/config.worktree"]);
});

test("admission rejects a gitlink before status traverses a nested checkout", async () => {
  const parent = await repository("parent");
  const child = path.join(parent, "component");
  await mkdir(child);
  await git(child, "init", "-q");
  await git(child, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-q", "--allow-empty", "-m", "nested baseline");
  await git(child, "config", "filter.fixture.required", "false");
  const oid = (await git(child, "rev-parse", "HEAD")).stdout.trim();
  await git(parent, "update-index", "--add", "--cacheinfo", `160000,${oid},component`);
  const sub = path.join(parent, "other");
  await mkdir(sub);
  const control = await bridge.inspectRepositoryGitControlSurface(sub);
  assert.deepEqual(control.unsafeKeys, ["gitlink"]);
  const readiness = await bridge.verifyJobWorkspaceReadiness({ cwd: parent }, { lockType: "write" }, "write");
  assert.equal(readiness.errorType, "git_repository_config_unsafe");
});

test("the index scan covers the root with explicit core.worktree or GIT_WORK_TREE", async () => {
  const cwd = await repository("configured-worktree");
  const child = path.join(cwd, "nested");
  await mkdir(child);
  const oid = (await git(cwd, "rev-parse", "HEAD")).stdout.trim();
  await git(cwd, "update-index", "--add", "--cacheinfo", `160000,${oid},component`);
  const explicitEnv = { GIT_WORK_TREE: cwd, GIT_DIR: path.join(cwd, ".git") };
  assert.deepEqual((await bridge.inspectRepositoryGitControlSurface(child, explicitEnv)).unsafeKeys, ["gitlink"]);
  await git(cwd, "config", "core.worktree", cwd);
  assert.deepEqual((await bridge.inspectRepositoryGitControlSurface(child)).unsafeKeys, ["gitlink"]);
});

test("object-reading rev-parse and streamed index reads respect admission", async () => {
  const cwd = await repository("object-read");
  await git(cwd, "config", "filter.fixture.required", "false");
  const resolved = await bridge.runCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], cwd);
  assert.equal(resolved.errorType, "git_repository_config_unsafe");
  const index = await bridge.captureGitIndexIdentity(cwd);
  assert.equal(index.ok, false);
});

test("bridge Git refuses promisor repositories even when the object is already local", async () => {
  const cwd = await repository("promisor");
  await git(cwd, "config", "remote.fixture.promisor", "true");
  const controls = await bridge.inspectRepositoryGitControlSurface(cwd);
  assert.deepEqual(controls.unsafeKeys, ["remote.fixture.promisor"]);
  assert.equal(bridge.buildTrustedGitEnv().GIT_NO_LAZY_FETCH, "1");
});

test("control file reads reject oversized inputs in admission and fingerprinting", async () => {
  const cwd = await repository("control-size");
  await writeFile(path.join(cwd, ".git", "info", "attributes"), Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  assert.equal((await bridge.inspectRepositoryGitControlSurface(cwd)).errorType, "git_repository_config_unreadable");
  assert.equal((await bridge.gitControlSurfaceFingerprint(cwd)).ok, false);
});

test("Git paths preserve internal newlines and a trailing carriage return", { skip: process.platform === "win32" }, async () => {
  const cwd = await repository("embedded\nnewline\r");
  assert.equal((await bridge.inspectRepositoryGitControlSurface(cwd)).ok, true);
  assert.equal((await bridge.gitControlSurfaceFingerprint(cwd)).ok, true);
  const ready = await bridge.verifyJobWorkspaceReadiness({ cwd }, { lockType: "read" }, "off");
  assert.equal(ready.root, cwd);
  assert.equal(ready.ok, true);
});


test("a FIFO control file fails closed without waiting for a writer", { skip: process.platform === "win32" }, async () => {
  const cwd = await repository("control-fifo");
  const fifo = path.join(cwd, ".git", "info", "attributes");
  await promisify(execFile)("mkfifo", [fifo], { env });
  const inspected = Promise.all([
    bridge.inspectRepositoryGitControlSurface(cwd),
    bridge.gitControlSurfaceFingerprint(cwd),
  ]);
  let timer;
  try {
    const [control, fingerprint] = await Promise.race([
      inspected,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Git control reads waited for a FIFO writer")), 3_000);
      }),
    ]);
    assert.equal(control.errorType, "git_repository_config_unreadable");
    assert.equal(fingerprint.ok, false);
  } finally {
    clearTimeout(timer);
    // Let a regressed blocking reader finish so the test process can still exit.
    const rescue = await open(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    await rescue.close();
  }
});
