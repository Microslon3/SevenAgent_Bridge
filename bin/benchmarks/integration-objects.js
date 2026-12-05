// Compare the two production object readers with the same isolated Git simulation.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { parseArgs, promisify } from "node:util";
import { digest, percentile } from "./metrics.js";

const { values } = parseArgs({ options: {
  sizes: { type: "string", default: "1,10,100,1000" },
  samples: { type: "string", default: "3" },
  mode: { type: "string", default: "both" },
  out: { type: "string" },
} });
const sizes = values.sizes.split(",").map(Number);
const samples = Number(values.samples);
assert.ok(sizes.every(size => Number.isInteger(size) && size >= 1 && size <= 1000));
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 30);
assert.ok(["legacy", "batch", "both"].includes(values.mode));

const { execFile, execFileSync, spawn } = childProcess;
let counting;
function count(executable, args) {
  if (!counting || !/^git(?:\.exe)?$/i.test(path.basename(executable))) return;
  counting.gitProcesses++;
  if (args?.includes("cat-file")) counting.objectProcesses++;
}
childProcess.execFile = function (command, args, ...rest) {
  count(command, args);
  return execFile(command, args, ...rest);
};
childProcess.execFile[promisify.custom] = function (command, args, ...rest) {
  count(command, args);
  return execFile[promisify.custom](command, args, ...rest);
};
childProcess.spawn = function (command, args, options) {
  count(command, args);
  return spawn(command, args, options);
};
syncBuiltinESMExports();

const root = await mkdtemp(path.join(await realpath(tmpdir()), "bridge-object-bench-"));
try {
  const configHome = path.join(root, "config");
  await mkdir(configHome);
  process.argv.push("--self-test");
  Object.assign(process.env, {
    XDG_CONFIG_HOME: configHome,
    CODEX_OPENCODE_STATE_DIR: path.join(root, "state"),
    CODEX_OPENCODE_LOG_LEVEL: "off",
    GIT_CONFIG_GLOBAL: path.join(root, "fixture.gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  });
  await writeFile(process.env.GIT_CONFIG_GLOBAL, "");
  const { getTrustedGitExecutable } = await import("../../lib/git-executable.js");
  const { __selfTest: { internals: I } } = await import("../../server.js");
  const git = getTrustedGitExecutable();
  const report = { version: 1, platform: process.platform, arch: process.arch, node: process.version,
    git: execFileSync(git, ["--version"], { encoding: "utf8", windowsHide: true }).trim(),
    concurrency: 1, samples, cases: [] };
  for (const size of sizes) {
    const cwd = await mkdtemp(path.join(root, `case-${size}-`));
    const patchFile = path.join(root, `case-${size}.patch`);
    const commit = args => execFileSync(git, args, { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    commit(["init", "-q", "--object-format=sha1"]);
    commit(["config", "core.autocrlf", "false"]);
    const files = Array.from({ length: size }, (_, i) => `file-${String(i).padStart(4, "0")}.txt`);
    for (const [i, file] of files.entries()) await writeFile(path.join(cwd, file), `before ${i}\n`);
    commit(["add", "--all"]);
    commit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"]);
    const targetHead = commit(["rev-parse", "HEAD"]).toString("utf8").trim();
    let bytes = 0;
    for (const [i, file] of files.entries()) {
      const body = `after ${i}\n`;
      await writeFile(path.join(cwd, file), body);
      bytes += Buffer.byteLength(body);
    }
    commit(["add", "--all"]);
    await writeFile(patchFile, commit(["diff", "--cached", "--binary", "--full-index", targetHead, "--"]));
    await I.runCommand("git", ["status", "--porcelain"], cwd, 15_000);
    let expectedDigest;
    const cases = [];
    for (const mode of values.mode === "both" ? ["legacy", "batch"] : [values.mode]) {
      const runs = [];
      for (let i = 0; i <= samples; i++) {
        const lag = monitorEventLoopDelay({ resolution: 10 });
        const phases = {};
        const counters = { gitProcesses: 0, objectProcesses: 0 };
        let peakRssBytes = process.memoryUsage.rss();
        const sampler = setInterval(() => { peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss()); }, 10);
        lag.enable();
        let result;
        const began = performance.now();
        counting = counters;
        try {
          result = await I.integrationTimingStorage.run(phases,
            () => I.simulateIntegrationPatchSnapshot({ cwd, targetHead, patchFile, files, objectReader: mode }));
        } finally {
          counting = undefined;
          clearInterval(sampler);
          lag.disable();
        }
        const elapsedMs = performance.now() - began;
        assert.equal(result.ok, true, result.error);
        assert.equal(result.snapshot.size, size);
        const resultSha256 = digest({ snapshot: [...result.snapshot], index: [...result.indexSnapshot] });
        expectedDigest ??= resultSha256;
        assert.equal(resultSha256, expectedDigest);
        assert.equal(counters.objectProcesses, mode === "legacy" ? 2 * size : 2);
        runs.push({ elapsedMs, objectMs: phases.simulateObjects.ms, ...counters, bytes, resultSha256,
          peakRssBytes: Math.max(peakRssBytes, process.memoryUsage.rss()), eventLoopP95Ms: lag.percentile(95) / 1e6 });
      }
      const warm = runs.slice(1);
      const times = key => ({ p50: percentile(warm.map(item => item[key]), 0.5), p95: percentile(warm.map(item => item[key]), 0.95) });
      cases.push({ mode, first: runs[0], warm, summary: { elapsedMs: times("elapsedMs"), objectMs: times("objectMs"),
        eventLoopP95Ms: times("eventLoopP95Ms"), peakRssBytes: Math.max(...warm.map(item => item.peakRssBytes)) } });
    }
    report.cases.push({ files: size, cases });
  }
  const json = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(values.out, json);
  else process.stdout.write(json);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
