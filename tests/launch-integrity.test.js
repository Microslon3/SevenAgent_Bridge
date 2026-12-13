import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildRelease } from "../bin/build-release.js";
import { buildRuntimePins, libDigest, RUNTIME_PINS_ENV } from "../bin/lib-digest.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const scratchDirectory = async (prefix) => realpath(await mkdtemp(path.join(tmpdir(), prefix)));
const cleanEnv = (scratch) => ({
  ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:CODEX_OPENCODE_|OPENCODE_|XDG_|SEVENAGENT_|NODE_OPTIONS$)/i.test(key))),
  CODEX_HOME: path.join(scratch, "codex"),
  XDG_CONFIG_HOME: path.join(scratch, "config"),
  XDG_STATE_HOME: path.join(scratch, "xdg-state"),
  XDG_DATA_HOME: path.join(scratch, "data"),
  XDG_CACHE_HOME: path.join(scratch, "cache"),
  CODEX_OPENCODE_STATE_DIR: path.join(scratch, "state"),
  CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS: "false",
  CODEX_OPENCODE_WORKTREE_MODE: "off",
});

function refuses(server, env, message) {
  const run = spawnSync(process.execPath, [server], {
    env, cwd: path.dirname(server), encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, message);
}

async function serves(server, env) {
  const client = new Client({ name: "launch-integrity", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server], cwd: path.dirname(server), env, stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    await client.connect(transport, { timeout: 60_000 });
    const { tools } = await client.listTools(undefined, { timeout: 60_000 });
    assert.ok(tools.some(({ name }) => name === "get_opencode_bridge_status"));
  } catch (error) {
    throw new Error(`${error.message}\n${stderr}`, { cause: error });
  } finally {
    await client.close();
  }
}

test("startup refuses a changed module before loading Bridge dependencies", async () => {
  const scratch = await scratchDirectory("bridge-launch-");
  try {
    for (const relative of ["server.js", "bridge-runtime.js", "package.json", "bin", "lib"]) {
      await cp(path.join(root, relative), path.join(scratch, relative), { recursive: true });
    }
    const server = path.join(scratch, "server.js");
    const env = cleanEnv(scratch);
    env.CODEX_OPENCODE_EXPECTED_SERVER_SHA256 = sha256(await readFile(server));
    env.CODEX_OPENCODE_EXPECTED_LIB_SHA256 = (await libDigest(scratch)).sha256;
    env[RUNTIME_PINS_ENV] = JSON.stringify({ verifier: sha256(await readFile(path.join(scratch, "bin", "lib-digest.js"))) });
    // No dependencies are installed here. The integrity refusal must precede even module resolution.
    await writeFile(path.join(scratch, "lib", "env.js"), "throw new Error('module should not load');\n");
    refuses(server, env, /lib\/ does not match CODEX_OPENCODE_EXPECTED_LIB_SHA256/);
    const verifier = path.join(scratch, "bin", "lib-digest.js");
    await writeFile(verifier, "throw new Error('verifier should not load');\n");
    refuses(server, env, /bin\/lib-digest\.js does not match the pinned SHA-256/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("npm-style nested command links bind both the link and its local target", {
  skip: process.platform === "win32" ? "npm uses command shims on Windows" : false,
}, async (t) => {
  const scratch = await scratchDirectory("bridge-launch-npm-bin-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(path.join(scratch, "bin"));
  for (const relative of ["package.json", "package-lock.json", "bin/lib-digest.js"]) {
    await cp(path.join(root, relative), path.join(scratch, relative));
  }
  const nested = path.join(scratch, "node_modules", "@scope", "parent", "node_modules");
  const executable = path.join(nested, "semver", "bin", "semver");
  const link = path.join(nested, ".bin", "semver");
  await mkdir(path.dirname(executable), { recursive: true });
  await mkdir(path.dirname(link));
  await writeFile(executable, "// fixture\n");
  await symlink("../semver/bin/semver", link);

  const original = JSON.parse(await buildRuntimePins(scratch, {})).nodeModules;
  await appendFile(executable, "\n");
  assert.notEqual(JSON.parse(await buildRuntimePins(scratch, {})).nodeModules, original);
  await rm(link);
  await symlink("../../parent.js", link);
  await assert.rejects(buildRuntimePins(scratch, {}), /Symbolic links and junctions are not allowed in node_modules/);
});

test("dependency digest matches an independent known digest across read batches", async (t) => {
  const scratch = await scratchDirectory("bridge-launch-digest-batches-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(path.join(scratch, "bin"));
  for (const relative of ["package.json", "package-lock.json", "bin/lib-digest.js"]) {
    await cp(path.join(root, relative), path.join(scratch, relative));
  }
  // Span three read batches and mix paths in creation order.
  const fixture = Array.from({ length: 40 }, (_, index) => (
    `node_modules/${["zeta", "alpha", "mid", "nested/deep", "bin"][index % 5]}/file-${String(39 - index).padStart(2, "0")}.js`));
  const contents = new Map(fixture.map((relative, index) => [relative, Buffer.from(`module.exports = ${index};\n`)]));
  for (const relative of fixture) {
    const file = path.join(scratch, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents.get(relative));
  }
  const knownDigest = () => sha256([...contents.keys()].sort()
    .map((relative) => `${relative}\0${sha256(contents.get(relative))}\n`).join(""));
  const pinned = async () => JSON.parse(await buildRuntimePins(scratch, {})).nodeModules;

  const original = knownDigest();
  assert.equal(await pinned(), original);

  // Same-length edits in the last sorted block change the digest without changing file sizes.
  const last = [...fixture].sort().slice(-3);
  for (const relative of last) {
    const file = path.join(scratch, ...relative.split("/"));
    const bytes = Buffer.from(contents.get(relative).toString().replace("module.exports", "module.exportz"));
    assert.equal(bytes.length, contents.get(relative).length);
    contents.set(relative, bytes);
    await writeFile(file, bytes);
  }
  const edited = knownDigest();
  assert.notEqual(edited, original);
  assert.equal(await pinned(), edited);

  // A removal drops the entry instead of leaving a stale digest input.
  const removed = last[0];
  await rm(path.join(scratch, ...removed.split("/")));
  contents.delete(removed);
  const afterRemoval = knownDigest();
  assert.notEqual(afterRemoval, edited);
  assert.equal(await pinned(), afterRemoval);
});

test("development without pins still serves MCP", async (t) => {
  const scratch = await scratchDirectory("bridge-launch-dev-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await serves(path.join(root, "server.js"), cleanEnv(scratch));
});

test("a built release authenticates dependencies before loading them", async (t) => {
  const scratch = await scratchDirectory("bridge-launch-release-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const release = path.join(scratch, "release");
  const published = await buildRelease({
    sourceRoot: root, destination: release, installDependencies: true,
    dependencyInstaller: async (target) => {
      // Reuse the test runner's lockfile install and omit npm's platform-specific CLI shims.
      const modules = path.join(root, "node_modules");
      await cp(modules, path.join(target, "node_modules"), {
        recursive: true,
        filter: (file) => !(path.basename(file) === ".bin" && path.basename(path.dirname(file)) === "node_modules"),
      });
    },
  });
  const server = path.join(release, "server.js");
  const env = {
    ...cleanEnv(scratch),
    XDG_CONFIG_HOME: release,
    CODEX_OPENCODE_AGENT_DIR: path.join(release, "opencode", "agents"),
    CODEX_OPENCODE_SKILL_DIR: path.join(release, "opencode", "skills"),
    CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256: published.releaseManifestSha256,
  };
  await serves(server, env);
  const dependency = path.join(release, "node_modules", "@modelcontextprotocol", "sdk", "package.json");
  await appendFile(dependency, "\n");
  refuses(server, env, /file integrity check failed for node_modules\/@modelcontextprotocol\/sdk\/package\.json/);
  await rm(dependency);
  refuses(server, env, /unexpected or missing files were detected/);
});

const guard = process.env.BRIDGE_TEST_WINDOWS_GUARD;
const core = process.env.BRIDGE_TEST_RUST_CORE;
const wasm = process.env.BRIDGE_TEST_REDACTION_WASM;
test("a pinned Windows profile checks all native artifacts before starting the Job Object launcher", {
  skip: process.platform !== "win32" || !guard || !core || !wasm ? "compiled Windows guard, Rust core and WASM required" : false,
}, async (t) => {
  const scratch = await scratchDirectory("bridge-launch-windows-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const env = cleanEnv(scratch);
  for (const [name, source] of Object.entries({
    CODEX_OPENCODE_WINDOWS_PROCESS_GUARD: guard,
    CODEX_OPENCODE_RUST_CORE: core,
    CODEX_OPENCODE_REDACTION_WASM: wasm,
  })) {
    env[name] = path.join(scratch, path.basename(source));
    await cp(source, env[name]);
  }
  const server = path.join(root, "server.js");
  env.CODEX_OPENCODE_EXPECTED_SERVER_SHA256 = sha256(await readFile(server));
  env.CODEX_OPENCODE_EXPECTED_LIB_SHA256 = (await libDigest(root)).sha256;
  env[RUNTIME_PINS_ENV] = await buildRuntimePins(root, env);

  const receipts = path.join(env.CODEX_OPENCODE_STATE_DIR, "provider-drain-receipts");
  await mkdir(receipts, { recursive: true });
  await serves(server, env);
  assert.ok((await readdir(receipts)).some((file) => /^queue-\d+-[a-f0-9]{64}\.empty$/.test(file)));

  for (const name of ["CODEX_OPENCODE_RUST_CORE", "CODEX_OPENCODE_WINDOWS_PROCESS_GUARD", "CODEX_OPENCODE_REDACTION_WASM"]) {
    const file = env[name];
    const reviewed = await readFile(file);
    await appendFile(file, "\n");
    refuses(server, env, new RegExp(`${name} does not match its pinned SHA-256`));
    await writeFile(file, reviewed);
    await rename(file, `${file}.missing`);
    refuses(server, env, new RegExp(`Cannot read ${name} artifact`));
    await rename(`${file}.missing`, file);
  }
});
