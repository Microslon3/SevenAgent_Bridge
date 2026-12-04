import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestFixtureRoot, prepareTestEnvironment } from "../../bin/test-runner.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const configurations = {
  core: {
    crate: "bridge-core", binary: "bridge-core", binaryKey: "CODEX_OPENCODE_RUST_CORE",
    suites: ["opencode-rust-metrics.test.js", "git-patch-rust.test.js", "validation-rust-admission.test.js",
      "native-core-resident.test.js", "rust-mcp-stdio.test.js", "property-locks.js",
      "queue-ownership-rust.test.js", "queue-heartbeat-rust.test.js", "queue-recovery-rust.test.js"],
  },
  "windows-guard": {
    crate: "windows-process-guard", binary: "bridge-windows-process-guard", binaryKey: "BRIDGE_TEST_WINDOWS_PROCESS_GUARD",
    suites: ["windows-process-guard.test.js", "windows-process-table.test.js"],
  },
};

const mode = process.argv[2] || "core";
if (!Object.hasOwn(configurations, mode) || process.argv.length > 3) throw new Error("Usage: test-rust.js [core|windows-guard]");
if (mode === "windows-guard" && process.platform !== "win32") throw new Error("The Windows guard suite requires Windows Job Objects.");
const { crate, binary, binaryKey, suites } = configurations[mode];

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.error?.message || result.signal || `exit ${result.status}`})`);
  }
}

const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const rust = execFileSync("rustc", ["--version", "--verbose"], { cwd: root, encoding: "utf8" });
const target = rust.match(/^host: ([\w-]+)\s*$/m)?.[1];
if (!target) throw new Error("Could not identify the installed Rust host target.");
console.log(`Commit: ${commit}\nPlatform: ${process.platform}-${process.arch}, Node ${process.version}\n${rust.trim()}`);

const fixture = await createTestFixtureRoot();
try {
  const targetDir = path.join(fixture, "cargo");
  const cargoOptions = ["--locked", "--release", "--manifest-path", `native/${crate}/Cargo.toml`,
    "--target", target, "--target-dir", targetDir];
  run("cargo", ["test", ...cargoOptions]);
  run("cargo", ["build", ...cargoOptions, "--bin", binary]);

  const executable = path.join(targetDir, target, "release", binary + (process.platform === "win32" ? ".exe" : ""));
  const info = await lstat(executable).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!info?.isFile() || !info.size) throw new Error(`Native test prerequisite missing: Cargo did not produce ${executable}`);
  console.log(`Native binary: ${executable}\nSHA-256: ${createHash("sha256").update(await readFile(executable)).digest("hex")}`);

  const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|PSMODULEPATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)$/i.test(key)));
  const env = await prepareTestEnvironment(path.join(fixture, "environment"), systemEnv, { copyProfiles: false });
  env.GIT_CONFIG_NOSYSTEM = "1";
  env[binaryKey] = executable;
  console.log(`Node native fixtures (${suites.length} suites): ${suites.join(", ")}`);
  run(process.execPath, ["--test", "--test-concurrency=1", ...suites.map((suite) => `tests/${suite}`)], env);
} finally {
  await rm(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
}
