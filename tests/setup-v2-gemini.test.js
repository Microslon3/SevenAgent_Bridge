import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArguments, runSetup } from "../bin/setup.js";

test("V2 Gemini setup dry-run pins plural plugin config, runtime tree and bridge manifest", async t => {
  const base = await mkdtemp(path.join(tmpdir(), "bridge-v2-gemini-setup-"));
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
  const result = await runSetup(options, context);
  assert.equal(result, 0);
  assert.equal(await import("node:fs/promises").then(({ access }) => access(path.join(base, "runtime")).then(() => true, () => false)), false);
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
