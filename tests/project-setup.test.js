import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sqlite, { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";
import { runInstall } from "../bin/install.js";
import { hashContent } from "../bin/skill-package.js";
import { getTrustedGitExecutable } from "../lib/git-executable.js";
import { assertConfiguredProjectState, checkPrivateProjectDirectory } from "../lib/state/project-paths.js";
import { createStateCrypto } from "../lib/state/crypto.js";
import * as setupModule from "../bin/setup.js";

const { parseArguments, runSetup } = setupModule;

const setup = fileURLToPath(new URL("../bin/setup.js", import.meta.url));

test("project state is scoped to the absolute checkout in a private user directory", async (t) => {
  const { root, project, home, env, options, dependencies } = await fixture(t);
  const other = path.join(root, "another", path.basename(project));
  await mkdir(other, { recursive: true });
  const first = options().stateDir;
  const second = parseArguments(["--project-dir", other], env).stateDir;
  assert.equal(first, options().stateDir);
  assert.ok(path.relative(home, first) && !path.relative(home, first).startsWith(".."));
  assert.ok(path.relative(project, first).startsWith(".."));
  assert.notEqual(first, second);
  assert.equal(await runSetup(options("--yes"), dependencies), 0);
  assert.equal(await runSetup(parseArguments(["--project-dir", other, "--yes"], env), {
    ...dependencies, healthRun: () => ({ status: 0 }),
  }), 0);
  for (const checkout of [project, other]) {
    const config = parse(await readFile(path.join(checkout, ".codex", "config.toml"), "utf8"));
    const configured = { ...env, ...config.mcp_servers.opencode.env };
    await assertConfiguredProjectState(configured);
    await assert.rejects(assertConfiguredProjectState({ ...configured, CODEX_OPENCODE_STATE_DIR: checkout }), /unexpected private state/);
  }
});

test("private state can be reserved exclusively and remains readable to the current user", async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, "private-reservation");
  assert.equal(await checkPrivateProjectDirectory(target), false);
  assert.equal(await checkPrivateProjectDirectory(target, true, { exclusive: true }), true);
  await writeFile(path.join(target, "sentinel"), "fixture");
  await assert.rejects(checkPrivateProjectDirectory(target, true, { exclusive: true }), { code: "EEXIST" });
  assert.equal(await checkPrivateProjectDirectory(target), true);
  assert.equal(await readFile(path.join(target, "sentinel"), "utf8"), "fixture");
});

test("project setup refuses an external state root that links back inside the checkout", async (t) => {
  const { project, options, dependencies } = await fixture(t);
  const destination = options().stateDir;
  await mkdir(path.dirname(destination), { recursive: true });
  await symlink(project, destination, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(runSetup(options("--yes"), dependencies), /outside|link or junction/);
  assert.deepEqual(await readdir(project), []);
});

test("project setup rejects a private home inside a linked checkout and supports managed worktrees", async (t) => {
  const { root, project, env, options, dependencies } = await fixture(t);
  const linked = path.join(root, "linked-worktree");
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "no-global-config") });
  const git = getTrustedGitExecutable();
  for (const args of [["init", "-q"], ["-c", "user.name=Bridge Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "--no-gpg-sign", "-qm", "fixture"], ["worktree", "add", "--detach", linked]]) {
    assert.equal(spawnSync(git, args, { cwd: project, env: gitEnv, windowsHide: true }).status, 0);
  }
  const linkedEnv = { ...env, USERPROFILE: linked, HOME: linked };
  await assert.rejects(runSetup(parseArguments(["--project-dir", project, "--yes"], linkedEnv), { ...dependencies, env: linkedEnv }),
    /outside the checkout and its Git worktrees/);
  assert.deepEqual(await readdir(linked), [".git"]);
  assert.equal(await runSetup(options("--yes"), dependencies), 0);
  const managed = path.join(options().stateDir, "worktrees", "managed-worktree");
  assert.equal(spawnSync(git, ["worktree", "add", "--detach", managed], { cwd: project, env: gitEnv, windowsHide: true }).status, 0);
  const config = parse(await readFile(path.join(project, ".codex", "config.toml"), "utf8"));
  await assertConfiguredProjectState({ ...env, ...config.mcp_servers.opencode.env });
});

async function snapshot(root) {
  const contents = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    contents[entry.name] = entry.isDirectory() ? await snapshot(file) : await readFile(file, "utf8");
  }
  return contents;
}

async function fixture(t) {
  // The host's system temp can itself sit under a Git checkout (for example a home repository).
  const root = await realpath(await mkdtemp(path.join(path.dirname(path.dirname(path.dirname(setup))), "bridge-project-setup-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = path.join(root, "Selected project");
  const home = path.join(root, "home");
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    CODEX_HOME: path.join(home, "codex-user"), CLAUDE_CONFIG_DIR: path.join(home, "claude-user"),
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state") };
  await mkdir(project);
  for (const file of [path.join(env.CODEX_HOME, "config.toml"), path.join(env.CODEX_HOME, "auth.json"),
    path.join(env.CLAUDE_CONFIG_DIR, ".claude.json"), path.join(home, ".cursor", "mcp.json"),
    path.join(home, ".agents", "skills", "installed", "SKILL.md"),
    path.join(env.XDG_DATA_HOME, "opencode", "auth.json")]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `unchanged sentinel ${path.basename(file)}\n`);
  }
  const originalHome = await snapshot(home);
  const options = (...flags) => parseArguments(["--project-dir", project, ...flags], env);
  const calls = [];
  const dependencies = {
    env, log: () => {},
    commands: Object.fromEntries(["git", "opencode", "codex", "claude"].map(name => [name, { command: name, args: [] }])),
    run: (command, args, probeEnv) => {
      calls.push([command.command, ...args]);
      for (const key of ["CODEX_HOME", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
        assert.ok(probeEnv[key]);
        assert.notEqual(probeEnv[key], env[key], `${key} must be isolated during version probes`);
      }
      return { status: 0, stdout: "1.18.32" };
    },
    healthRun: (_command, args) => {
      assert.deepEqual(args.slice(1), ["--health-only", "--isolated-state", "--config", path.join(project, ".codex", "config.toml")]);
      return { status: 0, stdout: "Health fixture accepted" };
    },
  };
  return { root, project, home, env, originalHome, options, dependencies, calls };
}

async function legacyFixture(t) {
  let db;
  t.after(() => db?.close());
  const instance = await fixture(t);
  const { project, options, dependencies } = instance;
  const config = path.join(project, ".codex", "config.toml");
  const source = path.join(project, ".codex", "codex-opencode-mcp");
  const destination = options().stateDir;
  assert.equal(await runSetup(options("--yes"), dependencies), 0);
  await rename(destination, source);
  const previous = parse(await readFile(config, "utf8"));
  const entry = previous.mcp_servers.opencode;
  delete entry.env.CODEX_OPENCODE_PROJECT_DIR;
  Object.assign(entry.env, { CODEX_OPENCODE_STATE_DIR: source,
    XDG_DATA_HOME: path.join(source, "opencode-data"), XDG_STATE_HOME: path.join(source, "opencode-state"),
    XDG_CACHE_HOME: path.join(source, "opencode-cache") });
  const oldConfig = stringify(previous);
  await writeFile(config, oldConfig);
  const manifestPath = path.join(source, "installation-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const managed = parse(oldConfig).mcp_servers.opencode;
  delete managed.env.CODEX_OPENCODE_REQUIRE_RUNTIME_MODEL_EVIDENCE;
  manifest.projectMcpEntrySha256 = hashContent(JSON.stringify(managed));
  await writeFile(manifestPath, JSON.stringify(manifest));
  const crypto = root => createStateCrypto({ effectiveBridgeStateDirectory: () => root, assertNoLinkedPath: async () => {}, CONFIG: {} });
  const request = { prompt: "synthetic queue record" };
  const encrypted = await crypto(source).encryptQueueRequest(request, "job-fixture");
  const sqlite = path.join(source, "bridge-state.sqlite");
  db = new DatabaseSync(sqlite);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE opencode_jobs (job_id TEXT, request_encrypted TEXT);");
  db.prepare("INSERT INTO opencode_jobs (rowid, job_id, request_encrypted) VALUES (9, ?, ?)").run("job-fixture", encrypted);
  const authDir = path.join(source, "opencode-data", "opencode");
  await mkdir(authDir, { recursive: true });
  const authBytes = '{"fixture":"synthetic credential"}';
  await writeFile(path.join(authDir, "auth.json"), authBytes);
  const v2 = new DatabaseSync(path.join(authDir, "opencode.db"));
  try { v2.exec("CREATE TABLE credential (active INTEGER); INSERT INTO credential VALUES (1)"); }
  finally { v2.close(); }
  return { ...instance, config, oldConfig, source, destination, authBytes, request, crypto, db };
}

test("migration previews without writing and preserves synthetic V1, V2, queue and key state", async (t) => {
  const { options, dependencies, config, oldConfig, source, destination, authBytes, request, crypto } = await legacyFixture(t);
  const output = [];
  const logged = { ...dependencies, log: line => output.push(line) };
  assert.equal(await runSetup(options("--migrate-project-state", "--dry-run"), logged), 0);
  assert.match(output.join("\n"), /migration.*preview/i);
  assert.equal(output.some(line => line.includes("synthetic credential")), false);
  assert.equal(await readFile(config, "utf8"), oldConfig);
  await assert.rejects(readdir(destination), { code: "ENOENT" });
  assert.equal(await runSetup(options("--migrate-project-state", "--yes"), logged), 0);
  assert.equal(parse(await readFile(config, "utf8")).mcp_servers.opencode.env.CODEX_OPENCODE_STATE_DIR, destination);
  assert.equal(await readFile(path.join(destination, "opencode-data", "opencode", "auth.json"), "utf8"), authBytes);
  const v2 = new DatabaseSync(path.join(destination, "opencode-data", "opencode", "opencode.db"), { readOnly: true });
  try { assert.equal(v2.prepare("SELECT active FROM credential").get().active, 1); } finally { v2.close(); }
  const migrated = new DatabaseSync(path.join(destination, "bridge-state.sqlite"), { readOnly: true });
  try {
    const row = migrated.prepare("SELECT rowid, * FROM opencode_jobs").get();
    assert.equal(row.rowid, 9);
    assert.deepEqual(await crypto(destination).decryptQueueRequest(row.request_encrypted, row.job_id), request);
  } finally { migrated.close(); }
  assert.deepEqual(await readFile(path.join(destination, "queue-request.key")), await readFile(path.join(source, "queue-request.key")));
  assert.equal(await runSetup(options("--yes"), dependencies), 0);
  assert.equal(await readFile(path.join(destination, "opencode-data", "opencode", "auth.json"), "utf8"), authBytes);
  assert.equal(await readFile(path.join(source, "opencode-data", "opencode", "auth.json"), "utf8"), authBytes);
});

test("migration reports locked or conflicting state before replacing project registration", async (t) => {
  const { options, dependencies, config, oldConfig, destination, db } = await legacyFixture(t);
  db.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(runSetup(options("--migrate-project-state", "--yes"), dependencies), /migration.*(?:locked|busy)/i);
    assert.equal(await readFile(config, "utf8"), oldConfig);
  } finally { db.exec("ROLLBACK"); }
  await mkdir(destination);
  await assert.rejects(runSetup(options("--migrate-project-state", "--yes"), dependencies), /migration.*destination/i);
  assert.equal(await readFile(config, "utf8"), oldConfig);
});

test("migration with a checkpoint fallback refuses a pinned WAL snapshot before switching", {
  skip: typeof sqlite.backup === "function",
}, async (t) => {
  const { options, dependencies, config, oldConfig, source, db } = await legacyFixture(t);
  const reader = new DatabaseSync(path.join(source, "bridge-state.sqlite"), { readOnly: true });
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM opencode_jobs").get();
    db.exec("CREATE TABLE fixture_committed_after_snapshot (value TEXT)");
    await assert.rejects(runSetup(options("--migrate-project-state", "--yes"), dependencies), /migration.*locked/i);
    assert.equal(await readFile(config, "utf8"), oldConfig);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get("fixture_committed_after_snapshot"));
  } finally { reader.close(); }
});

test("interrupted migration before registration leaves the legacy installation recoverable", async (t) => {
  const { options, dependencies, config, oldConfig, source, authBytes } = await legacyFixture(t);
  await assert.rejects(runSetup(options("--migrate-project-state", "--yes"), { ...dependencies,
    beforeWrite: async file => { if (file.kind === "codex") throw new Error("synthetic pre-switch interruption"); },
  }), /migration failed during registration/i);
  assert.equal(await readFile(config, "utf8"), oldConfig);
  assert.equal(await readFile(path.join(source, "opencode-data", "opencode", "auth.json"), "utf8"), authBytes);
});

test("project setup applies a Codex-only entry in the project and leaves client homes intact", async (t) => {
  const { root, project, home, originalHome, options, dependencies, calls } = await fixture(t);
  const codex = path.join(project, ".codex");
  const config = path.join(codex, "config.toml");
  const stateDir = options().stateDir;
  const runtime = path.join(codex, "opencode-bridge-runtime");
  const prior = '# preserve project settings\r\nmodel = "example"\r\n[mcp_servers.other]\r\ncommand = "existing"\r\n';
  await mkdir(codex);
  await writeFile(config, prior);

  const rustCore = path.join(project, process.platform === "win32" ? "bridge-core.exe" : "bridge-core");
  await writeFile(rustCore, "configured helper fixture");
  dependencies.env.CODEX_OPENCODE_RUST_CORE = rustCore;
  const gitExecutable = getTrustedGitExecutable();
  dependencies.env.CODEX_OPENCODE_GIT_EXECUTABLE = gitExecutable;
  delete dependencies.commands.git;
  assert.equal(await runSetup(options("--yes", "--skills"), dependencies), 0);
  assert.deepEqual(calls, [[gitExecutable, "--version"], ["opencode", "--version"], ["codex", "--version"]]);
  const text = await readFile(config, "utf8");
  assert.ok(text.startsWith(prior));
  const { opencode, other } = parse(text).mcp_servers;
  assert.equal(other.command, "existing");
  assert.equal(opencode.command, process.execPath);
  assert.equal(path.basename(opencode.args[0]), "server.js");
  assert.equal(opencode.env.CODEX_HOME, undefined);
  assert.equal(opencode.env.CODEX_OPENCODE_STATE_DIR, stateDir);
  assert.equal(opencode.env.CODEX_OPENCODE_RUST_CORE, rustCore);
  assert.equal(opencode.env.CODEX_OPENCODE_GIT_EXECUTABLE, gitExecutable);
  assert.equal(opencode.env.XDG_CONFIG_HOME, runtime);
  assert.equal(opencode.env.XDG_DATA_HOME, path.join(stateDir, "opencode-data"));
  assert.equal(opencode.env.XDG_STATE_HOME, path.join(stateDir, "opencode-state"));
  assert.equal(opencode.env.XDG_CACHE_HOME, path.join(stateDir, "opencode-cache"));
  assert.equal(opencode.env.CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS, "false");
  assert.equal(opencode.env.CODEX_OPENCODE_EXTERNAL_RUNNERS, "");
  assert.equal(opencode.env.CODEX_OPENCODE_AUTO_INTEGRATE, "false");
  assert.equal(opencode.env.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT, "1");
  const runtimeConfig = JSON.parse(await readFile(path.join(runtime, "opencode", "opencode.jsonc"), "utf8"));
  assert.equal(runtimeConfig.plugin, undefined);
  const manifest = JSON.parse(await readFile(path.join(stateDir, "installation-manifest.json"), "utf8"));
  assert.deepEqual(manifest.standaloneDelegates, []);
  for (const { file } of manifest.files) assert.ok(file.startsWith(project + path.sep) || file === path.join(stateDir, "installation-manifest.json"), file);
  assert.deepEqual((await readdir(path.join(project, ".agents", "skills"))).sort(),
    ["bridge-delegate-opencode", "bridge-execute", "bridge-learn", "bridge-orchestrator", "bridge-plan"]);
  const after = await snapshot(project);
  assert.equal(await runSetup(options("--yes", "--skills"), dependencies), 0);
  assert.deepEqual(await snapshot(project), after);
  const { [path.basename(options().base)]: state, ...clientHomes } = await snapshot(home);
  assert.ok(state);
  assert.deepEqual(clientHomes, originalHome);
  assert.deepEqual((await readdir(root)).sort(), ["Selected project", "home"]);
});

test("project preview and a failed verification leave config and skill files intact", async (t) => {
  const { project, home, originalHome, options, dependencies } = await fixture(t);
  const codex = path.join(project, ".codex");
  const config = path.join(codex, "config.toml");
  await mkdir(codex);
  await writeFile(config, 'model = "keep"\n');
  const before = await snapshot(project);
  assert.equal(await runSetup(options("--dry-run"), dependencies), 0);
  assert.deepEqual(await snapshot(project), before);
  assert.equal(await runSetup(options(), { ...dependencies, confirm: async () => false }), 2);
  assert.deepEqual(await snapshot(project), before);
  await assert.rejects(runSetup(options("--yes"), { ...dependencies, healthRun: () => ({ status: 1 }) }), /rolled back safely/);
  assert.equal(await readFile(config, "utf8"), 'model = "keep"\n');
  const { [path.basename(options().base)]: privateState, ...clientHomes } = await snapshot(home);
  assert.ok(privateState);
  assert.deepEqual(clientHomes, originalHome);
  const state = options().stateDir;
  assert.deepEqual(await readdir(state), []);
  assert.deepEqual(await readdir(path.join(codex, "opencode-bridge-runtime", "opencode", "agents")), []);
});

test("project setup refuses unowned or modified MCP entries without replacing them", async (t) => {
  const { project, options, dependencies } = await fixture(t);
  const codex = path.join(project, ".codex");
  const config = path.join(codex, "config.toml");
  const entry = '[mcp_servers.opencode]\ncommand = "existing-command"\n';
  await mkdir(codex);
  await writeFile(config, entry);
  await assert.rejects(runSetup(options("--yes"), dependencies), /opencode.*conflict/i);
  assert.equal(await readFile(config, "utf8"), entry);
  assert.deepEqual(await readdir(codex), ["config.toml"]);
  await rm(config);
  assert.equal(await runSetup(options("--yes"), dependencies), 0);
  const withModel = (await readFile(config, "utf8")) + 'CODEX_OPENCODE_MODEL_ALLOWLIST = "opencode/example"\n';
  await writeFile(config, withModel);
  assert.equal(await runSetup(options("--yes", "--provider-limit", "2"), dependencies), 0);
  const changedLimit = await readFile(config, "utf8");
  assert.equal(parse(changedLimit).mcp_servers.opencode.env.CODEX_OPENCODE_MODEL_ALLOWLIST, "opencode/example");
  assert.equal(parse(changedLimit).mcp_servers.opencode.env.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT, "2");
  const edited = changedLimit.replace('CODEX_OPENCODE_AUTO_INTEGRATE = "false"', 'CODEX_OPENCODE_AUTO_INTEGRATE = "true"');
  await writeFile(config, edited);
  await assert.rejects(runSetup(options("--yes"), dependencies), /opencode.*conflict/i);
  assert.equal(await readFile(config, "utf8"), edited);
});

test("project setup rejects global paths, extra clients or workers, and invalid project roots", async (t) => {
  const { root, project, home, env, originalHome, options, dependencies } = await fixture(t);
  for (const [flag, value] of [
    ["--client", "auto"], ["--client", "both"], ["--client", "cursor"], ["--profile", "gemini"],
    ["--workers", "opencode,codex"], ["--delegates", "pi"], ["--standalone-delegates", "opencode"],
    ...["--codex-home", "--host-home", "--runtime-dir", "--state-dir", "--claude-config", "--claude-home", "--cursor-config",
      "--cursor-home", "--opencode-data-home", "--opencode-state-home"].map(flag => [flag, home]),
  ]) assert.throws(() => options(flag, value), /--project-dir/, flag);
  assert.throws(() => parseArguments(["--project-dir", "relative"], env), /absolute/);
  assert.throws(() => parseArguments(["--project-dir", home], env), /global Codex or user home/);
  const missing = path.join(root, "missing");
  await assert.rejects(runSetup(parseArguments(["--project-dir", missing], env), dependencies), /existing directory/);
  const issue = spawnSync(process.execPath, [setup, "--project-dir", project, "--client", "both", "--yes"], { env, encoding: "utf8" });
  assert.equal(issue.status, 2);
  assert.match(issue.stderr, /--project-dir/);
  assert.deepEqual(await snapshot(home), originalHome);
  assert.deepEqual(await readdir(project), []);
  assert.deepEqual((await readdir(root)).sort(), ["Selected project", "home"]);
});

test("project setup refuses to follow a linked config directory or project root", async (t) => {
  const { root, project, home, env, originalHome, options, dependencies } = await fixture(t);
  const type = process.platform === "win32" ? "junction" : "dir";
  const linked = path.join(root, "link-to-project");
  await symlink(project, linked, type);
  await assert.rejects(runSetup(parseArguments(["--project-dir", linked, "--yes"], env), dependencies), /link or junction/);
  await symlink(env.CODEX_HOME, path.join(project, ".codex"), type);
  await assert.rejects(runSetup(options("--yes"), dependencies), /link or junction/);
  assert.deepEqual(await snapshot(home), originalHome);
});

test("project setup protects a global Codex home that aliases the project config directory", async (t) => {
  const { root, project, env, dependencies } = await fixture(t);
  const configDir = path.join(project, ".codex");
  const alias = path.join(root, "global-codex-alias");
  await mkdir(configDir);
  await symlink(configDir, alias, process.platform === "win32" ? "junction" : "dir");
  const globalEnv = { ...env, CODEX_HOME: alias };
  await assert.rejects(runSetup(parseArguments(["--project-dir", project, "--yes"], globalEnv), { ...dependencies, env: globalEnv }),
    /global Codex or user home/);
  assert.deepEqual(await readdir(configDir), []);
});

test("the public bootstrap directs project setup to its CLI before prompting, probing or installing dependencies", async (t) => {
  const { project, home, originalHome, dependencies, calls } = await fixture(t);
  const installDependencies = () => { calls.push(["install dependencies"]); return { status: 1 }; };
  const dependencyMismatches = async () => { calls.push(["check dependencies"]); return ["fixture mismatch"]; };
  const ask = async () => { calls.push(["ask"]); throw new Error("unexpected interactive prompt"); };
  for (const flags of [["--yes"], ["--interactive"], ["--dry-run"]]) {
    await assert.rejects(runInstall(["--project-dir", project, ...flags], { ...dependencies, installDependencies, dependencyMismatches, ask }),
      /node bin\/setup\.js --project-dir/);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual(await readdir(project), []);
  assert.deepEqual(await snapshot(home), originalHome);
});

test("project subprocesses receive a disposable home and no ambient Git or credential settings", async (t) => {
  const { root, project, home, originalHome, options, dependencies } = await fixture(t);
  const stateDir = options().stateDir;
  const ambient = {
    GIT_INDEX_FILE: path.join(home, "alternate-index"), GIT_OBJECT_DIRECTORY: path.join(home, "alternate-objects"),
    GIT_TRACE: path.join(home, "git-trace"), GIT_CONFIG_GLOBAL: path.join(home, "ambient-git-config"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "true",
    NODE_OPTIONS: "--no-warnings", OPENAI_API_KEY: "synthetic-key-for-isolation-test",
  };
  const env = { ...dependencies.env, ...ambient };
  const verifyEnvironment = (childEnv, state) => {
    for (const key of Object.keys(ambient).filter(key => key !== "GIT_CONFIG_GLOBAL")) assert.equal(childEnv[key], undefined, key);
    assert.ok(childEnv.GIT_CONFIG_GLOBAL);
    assert.notEqual(childEnv.GIT_CONFIG_GLOBAL, ambient.GIT_CONFIG_GLOBAL);
    assert.equal(childEnv.GIT_CONFIG_NOSYSTEM, "1");
    assert.notEqual(childEnv.HOME, home);
    assert.equal(childEnv.CODEX_OPENCODE_STATE_DIR, state);
  };
  const gitFixture = path.join(root, "check-git-init.cjs");
  // Fail closed on ambient overrides before running the standalone fixture's Git init.
  await writeFile(gitFixture, `const assert = require("node:assert/strict");\n`
    + `for (const key of ${JSON.stringify(Object.keys(ambient).filter(key => key !== "GIT_CONFIG_GLOBAL"))}) assert.equal(process.env[key], undefined, key);\n`
    + `assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");\n`
    + `const result = require("node:child_process").spawnSync("git", process.argv.slice(2), { stdio: "inherit" });\n`
    + `process.exitCode = result.status ?? 1;\n`);
  const checks = [];
  assert.equal(await runSetup(options("--yes"), { ...dependencies, env,
    commands: { ...dependencies.commands, git: { command: process.execPath, args: [gitFixture] } },
    run: (_command, args, probeEnv) => {
      assert.deepEqual(args, ["--version"]);
      verifyEnvironment(probeEnv, undefined);
      checks.push("version");
      return { status: 0, stdout: "1.18.32" };
    },
    healthRun: (_command, args, smokeEnv) => {
      verifyEnvironment(smokeEnv, stateDir);
      assert.deepEqual(args.slice(1), ["--health-only", "--isolated-state", "--config", path.join(project, ".codex", "config.toml")]);
      checks.push("health");
      return { status: 0 };
    },
  }), 0);
  assert.deepEqual(checks, ["version", "version", "version", "health"]);
  const { [path.basename(options().base)]: state, ...clientHomes } = await snapshot(home);
  assert.ok(state);
  assert.deepEqual(clientHomes, originalHome);
});

test("project preview never displays preexisting Codex config values", async (t) => {
  const { project, options, dependencies } = await fixture(t);
  const config = path.join(project, ".codex", "config.toml");
  const unrelatedSentinel = "unrelated-config-sentinel";
  const managedSentinel = "managed-config-sentinel";
  const original = `[mcp_servers.other.env]\nTOKEN = "${unrelatedSentinel}"\n`;
  await mkdir(path.dirname(config));
  await writeFile(config, original);
  const output = [];
  const previewDependencies = { ...dependencies, log: line => output.push(line) };
  assert.equal(await runSetup(options("--dry-run"), previewDependencies), 0);
  assert.equal(output.some(line => line.includes(unrelatedSentinel)), false);
  assert.ok(output.some(line => line.includes(config) && line.includes("mcp_servers.opencode")));
  assert.equal(await readFile(config, "utf8"), original);

  await runSetup(options("--yes"), dependencies);
  const withUserValue = (await readFile(config, "utf8")) + `CODEX_OPENCODE_MODEL_ALLOWLIST = "opencode/${managedSentinel}"\n`;
  await writeFile(config, withUserValue);
  output.length = 0;
  assert.equal(await runSetup(options("--dry-run", "--provider-limit", "2"), previewDependencies), 0);
  assert.equal(output.some(line => line.includes(unrelatedSentinel) || line.includes(managedSentinel)), false);
  assert.equal(await readFile(config, "utf8"), withUserValue);
});

test("malformed project flag invocations leave the global operations log untouched", async (t) => {
  const { project, env, home, originalHome } = await fixture(t);
  const result = spawnSync(process.execPath, [setup, `--project-dir=${project}`, "--dry-run"], {
    env: { ...env, CODEX_OPENCODE_OPS_LOG: "on", CODEX_OPENCODE_STATE_DIR: path.join(home, "ambient-state") }, encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--project-dir/);
  assert.deepEqual(await snapshot(home), originalHome);
  assert.deepEqual(await readdir(project), []);
});

test("the Windows project path check requires an explicit drive or UNC share", () => {
  const { isFullyQualifiedProjectPath } = setupModule;
  assert.equal(typeof isFullyQualifiedProjectPath, "function");
  for (const candidate of ["C:\\work\\project", "D:/work/project", "\\\\server\\share\\project", "//server/share/project"]) {
    assert.equal(isFullyQualifiedProjectPath(candidate, path.win32), true, candidate);
  }
  for (const candidate of ["\\work\\project", "/work/project", "C:project", "project", "\\\\server"]) {
    assert.equal(isFullyQualifiedProjectPath(candidate, path.win32), false, candidate);
  }
  assert.equal(isFullyQualifiedProjectPath("/work/project", path.posix), true);
  assert.equal(isFullyQualifiedProjectPath("work/project", path.posix), false);
});
