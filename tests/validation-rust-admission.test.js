import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createValidationRuntime, parseCommandLine } from "../lib/validation-command.js";

const platformSuffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + platformSuffix, import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const allowlist = ["git", "node", "python3", "deno", "npm", "pnpm", "bun", "cmd"];
const windows = process.platform === "win32";
const runNativeCore = createNativeCoreRunner({ runCommand, rustCore });
const baseConfig = { validationExecutableAllowlist: allowlist, validationExecutableSha256Allowlist: [] };
const legacy = createValidationRuntime({ CONFIG: baseConfig, rustCore: "" });

function expected(command, requirePinnedExecutable) {
  let args;
  try {
    args = Array.isArray(command) ? command : parseCommandLine(command);
  } catch (error) {
    return { ok: false, errorType: "validation_command_parse_error", error: error.message };
  }
  if (!args.length) return { ok: false, errorType: "validation_command_parse_error", error: "Validation command is empty." };
  const error = legacy.validationCommandTrustError(args, { strictProjectPolicy: requirePinnedExecutable });
  return error ? { ok: false, errorType: "validation_command_untrusted", error } : { ok: true, args };
}

const fixtures = [
  "", " \r\n\t ", [], 'node "unterminated', 'node check.cjs "" marker ""',
  'node "C:\\Program Files\\check.cjs" C:\\src\\file', "node check\\ file.cjs marker",
  "node a\\\u205fnext \\u \ufeffa", "node a\u0085b", "node ./🧩.cjs", 'node ""\'abc\' ""',
  "node a\\", ['node', 'arg with spaces', ''], ["", "node"],
  ["npm", "test", "--filter", "x"], ["pnpm", "test", "--", "exec"],
  ["deno", "run", "local.ts"], ["python3", "-m", "unittest", "-c"],
  ["python3", "-X", "utf8", "-W", "default", "checks.py"],
  ["python3", "--check-hash-based-pycs", "always", "checks.py"],
  ["git", "rev-parse", "--verify", "HEAD"], ["git", "status", "--porcelain=v2"],
  ["git", "ls-files", "--cached", "--", "src"], ["git", "diff", "--check", "--", "../outside"],
  ["git", "diff", "--check", "--", "C:scratch"], ["git", "diff", "--check", "--", "\\root"],
  ["git", "diff", "--check", "--", "src", "--"], ["git", "diff", "--", "src"],
  ["git", "diff", "--check", "--output=fixture"], ["git", "status", "-c=extra"],
  ["git", "diff", "--check", "HEAD"], ["git", "--version", "extra"],
  ["git", "rev-parse", "--verify", "non-head"], ["git", "ls-files", "--", "path\u007f"],
  ["git", "diff", "--check", "--", "src/👋.js"], ["cmd", "/?"], ["missing", "--version"],
  ["C:git.exe", "--version"], ["C:\\Program Files\\git.exe", "--version"],
  ["/usr/bin/git/", "--version"], ["C:git.exe/", "--version"],
];

test("validation policies and exact argument vectors match on 160 cases", async () => {
  for (let seed = 0; seed < 80; seed++) {
    const command = seed < fixtures.length ? fixtures[seed]
      : seed % 2 ? ['node', 'checks.js', 'test-' + seed, '']
        : "git diff --check -- 'unicode-🧩-" + seed + "'";
    for (const requirePinnedExecutable of [false, true]) {
      const actual = await runNativeCore("--validation-admission-v1",
        JSON.stringify({ command, allowlist, windows, requirePinnedExecutable }));
      assert.deepEqual(actual, expected(command, requirePinnedExecutable),
        JSON.stringify({ command, requirePinnedExecutable }));
    }
  }
});

test("production preparation uses Rust and still verifies the actual executable and pin", async () => {
  const calls = [];
  let hashed = 0;
  let envCalls = 0;
  const runtime = createValidationRuntime({
    CONFIG: baseConfig, rustCore,
    runCommand: (...args) => { calls.push(args[1][0]); return runCommand(...args); },
    buildValidationEnv: () => { envCalls++; return process.env; },
    sha256File: async (file) => { hashed++; return createHash("sha256").update(await readFile(file)).digest("hex"); },
  });
  const denied = await runtime.prepareValidationCommand(["git", "diff", "--check", "--output=fixture"]);
  assert.equal(denied.errorType, "validation_command_untrusted");
  assert.match(denied.error, /option is forbidden/);
  assert.equal(envCalls, 0);
  assert.equal(hashed, 0);

  const approved = await runtime.prepareValidationCommand("git diff --check");
  assert.equal(approved.ok, true, approved.error);
  assert.deepEqual(approved.args, ["diff", "--no-ext-diff", "--no-textconv", "--check"]);
  assert.match(approved.executableSha256, /^[0-9a-f]{64}$/);

  const options = { requirePinnedExecutable: true, operatorExecutableHashes: [] };
  assert.match((await runtime.prepareValidationCommand("git --version", options)).error, /exact executable SHA-256/);
  const pinned = await runtime.prepareValidationCommand("git --version", {
    ...options, operatorExecutableHashes: [approved.executableSha256],
  });
  assert.equal(pinned.ok, true, pinned.error);
  assert.equal(pinned.executablePath, approved.executablePath);
  assert.equal(hashed, 3);
  assert.deepEqual(calls, Array(4).fill("--validation-admission-v1"));
});

test("an invalid native decision falls back to the existing lexical guard", async () => {
  const runtime = createValidationRuntime({
    CONFIG: baseConfig, rustCore,
    runCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, args: ["git", "--version"] }) }),
    buildValidationEnv: () => { throw new Error("Denied vector must not resolve executables."); },
  });
  const command = ["git", "status", "outside"];
  assert.deepEqual(await runtime.prepareValidationCommand(command), expected(command, false));
});
