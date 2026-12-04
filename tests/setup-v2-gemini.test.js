import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArguments, runSetup } from "../bin/setup.js";

async function setupFixture(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-v2-gemini-setup-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const packagePrefix = path.join(base, "plugin-prefix");
  const fixtureExecutable = path.join(base, process.platform === "win32" ? "opencode.exe" : "opencode");
  const fixtureDataHome = path.join(base, "opencode-data");
  const fixtureStateHome = path.join(base, "opencode-state");
  const packageRoot = path.join(packagePrefix, "node_modules", "@cortexkit", "opencode-antigravity-auth");
  const files = {
    "node_modules/@cortexkit/opencode-antigravity-auth/package.json": JSON.stringify({ name: "@cortexkit/opencode-antigravity-auth", version: "3.0.19" }),
    "node_modules/@cortexkit/opencode-antigravity-auth/server.js": "export default {};\n",
    "package-lock.json": JSON.stringify({ lockfileVersion: 3 }),
    "package.json": JSON.stringify({ private: true }),
  };
  const directories = ["node_modules", "node_modules/@cortexkit", "node_modules/@cortexkit/opencode-antigravity-auth"];
  const sha256 = content => createHash("sha256").update(content).digest("hex");
  const entries = [
    ...directories.map(relative => "D\0" + relative + "\n"),
    ...Object.entries(files).map(([relative, content]) => "F\0" + relative + "\0" + sha256(content) + "\n"),
  ];
  const independentlyApprovedTree = sha256(entries.join(""));
  await mkdir(packageRoot, { recursive: true });
  for (const [relative, content] of Object.entries(files)) await writeFile(path.join(packagePrefix, relative), content);
  const options = parseArguments([
    "--dry-run", "--client", "codex", "--profile", "gemini",
    "--v2-plugin-package-root", packagePrefix,
    "--v2-plugin-tree-sha256", independentlyApprovedTree,
    "--opencode-executable", fixtureExecutable,
    "--opencode-data-home", fixtureDataHome,
    "--opencode-state-home", fixtureStateHome,
    "--runtime-dir", path.join(base, "runtime"),
    "--state-dir", path.join(base, "state"),
    "--codex-home", path.join(base, "codex"),
  ]);
  const messages = [];
  const context = {
    env: { ...process.env, XDG_DATA_HOME: fixtureDataHome },
    checked: {
      ok: true, needsAuth: true,
      commands: { openCodeMajor: "2", opencode: { command: fixtureExecutable, args: [] } },
      clients: { codex: true, claude: false, cursor: false },
    },
    log: line => messages.push(String(line)),
  };
  return { base, options, context, messages, packagePrefix, packageRoot, files };
}

test("V2 Gemini setup dry-run pins plural plugin config, runtime tree and bridge manifest", async t => {
  const { base, options, context, messages, packagePrefix, packageRoot, files } = await setupFixture(t);
  const result = await runSetup(options, context);
  assert.equal(result, 0);
  await assert.rejects(access(path.join(base, "runtime")), { code: "ENOENT" });
  const output = messages.join("\n");
  assert.match(output, /plugins/);
  assert.match(output, /v2-plugin-integrity-manifest\.json/);
  assert.match(output, /3\.0\.19/);
  assert.match(output, /XDG_DATA_HOME/);
  assert.match(output, /Antigravity pool browser login/);
  await assert.rejects(runSetup({ ...options, v2PluginTreeSha256: undefined }, context), /from a reviewed npm prefix/);
  const serverFile = path.join(packageRoot, "server.js");
  await writeFile(serverFile, "export default { changed: true };\n");
  await assert.rejects(runSetup(options, context), /do not match the approved SHA-256/);
  await writeFile(serverFile, files["node_modules/@cortexkit/opencode-antigravity-auth/server.js"]);
  await writeFile(path.join(packagePrefix, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, changed: true }));
  await assert.rejects(runSetup(options, context), /do not match the approved SHA-256/);
});

test("a Gemini package that changed after setup preview is refused before client and login changes", async t => {
  const { options, context, packageRoot, files, messages } = await setupFixture(t);
  const currentConfig = [
    '[mcp_servers.other]', 'command = "existing-fixture"', '',
    '[mcp_servers.opencode]', 'command = "prior-installation"', '',
    '[mcp_servers.opencode.env]', 'CODEX_OPENCODE_CLI_MAJOR = "2"',
    `XDG_DATA_HOME = ${JSON.stringify(options.opencodeDataHome)}`, '',
  ].join("\n");
  const accountFile = path.join(options.runtimeDir, "opencode", "antigravity-accounts.json");
  const credentialFixture = '{"fixture":"dummy-account-secret"}\n';
  await mkdir(path.dirname(accountFile), { recursive: true });
  await mkdir(options.codexHome, { recursive: true });
  await writeFile(accountFile, credentialFixture);
  await writeFile(options.configPath, currentConfig);

  assert.equal(await runSetup(options, context), 0);
  let confirmed = false;
  await assert.rejects(runSetup({ ...options, dryRun: false }, { ...context, confirm: async () => {
    confirmed = true;
    await writeFile(path.join(packageRoot, "server.js"), "export default { changedAfterReview: true };\n");
    return true;
  } }), /do not match the approved SHA-256/);
  assert.equal(confirmed, true);
  assert.equal(await readFile(options.configPath, "utf8"), currentConfig);
  assert.equal(await readFile(accountFile, "utf8"), credentialFixture);
  await assert.rejects(access(path.join(options.stateDir, "v2-plugin-integrity-manifest.json")), { code: "ENOENT" });
  await writeFile(path.join(packageRoot, "server.js"), files["node_modules/@cortexkit/opencode-antigravity-auth/server.js"]);
  assert.equal(await runSetup(options, context), 0);
  assert.equal(await readFile(options.configPath, "utf8"), currentConfig);
  assert.equal(await readFile(accountFile, "utf8"), credentialFixture);
  assert.doesNotMatch(messages.join("\n"), /dummy-account-secret/);
});

test("Gemini package verification rejects a link even when its destination matches the approved bytes", async t => {
  const { base, options, context, packageRoot, files } = await setupFixture(t);
  const entry = path.join(packageRoot, "server.js");
  const original = path.join(base, "elsewhere.js");
  await writeFile(original, files["node_modules/@cortexkit/opencode-antigravity-auth/server.js"]);
  await rm(entry);
  try { await symlink(original, entry, "file"); }
  catch (error) {
    if (process.platform !== "win32" || !["ENOTSUP", "EPERM", "EACCES"].includes(error.code)) throw error;
    const externalDirectory = path.join(base, "linked-directory");
    await mkdir(externalDirectory);
    await symlink(externalDirectory, entry, "junction");
  }
  await assert.rejects(runSetup(options, context), /symbolic link or junction/);
  await assert.rejects(access(options.configPath), { code: "ENOENT" });
});
