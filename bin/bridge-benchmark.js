#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { availableParallelism, release } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeFixture, disposeFixture, seedHistory, exec } from "./benchmarks/fixture.js";
import { assertEquivalent, compareReports, digest, summarize } from "./benchmarks/metrics.js";
import { scenarios } from "./benchmarks/scenarios.js";
import { sampleProcessTree } from "./benchmarks/tree.js";

const source = path.dirname(fileURLToPath(new URL("../server.js", import.meta.url)));
const knownScenarios = ["toolsList", "history", "read", "scoped", "stream", "parallel", "write", "queue", "slot", "cancel", "refusal"];
const dimensions = {
  samples: [20, 1, 200], warmup: [3, 0, 100], cold: [5, 1, 100], seed: [18, 0, 2147483647],
  history: [5000, 100, 100000], events: [5000, 1, 9000], "delay-ms": [20, 0, 5000], "queue-hold-ms": [75, 0, 5000],
};
const round = value => Math.round(value * 1000) / 1000;

class MeasuredTransport extends StdioClientTransport {
  async start() {
    const started = performance.now();
    await super.start();
    this.spawnMs = round(performance.now() - started);
  }
}

async function binary(file, name) {
  if (!file) throw new Error(name + " is required for this mode.");
  const resolved = await realpath(file);
  if (!(await stat(resolved)).isFile()) throw new Error(name + " must be a binary file.");
  return { path: resolved, sha256: digest(await readFile(resolved)) };
}

async function openBridge(fixture, native, guard) {
  const started = performance.now();
  const client = new Client({ name: "bridge-benchmark", version: "1.0.0" });
  const server = path.join(source, "server.js");
  const env = { ...fixture.env, ...(native ? { CODEX_OPENCODE_RUST_CORE: native.path, CODEX_OPENCODE_RUST_CORE_SHA256: native.sha256 } : {}),
    ...(guard ? { CODEX_OPENCODE_WINDOWS_PROCESS_GUARD: guard.path, CODEX_OPENCODE_WINDOWS_PROCESS_GUARD_SHA256: guard.sha256 } : {}) };
  const transport = new MeasuredTransport({
    command: native?.path || process.execPath,
    args: native ? ["--mcp-stdio-v1", process.execPath, server] : [server],
    cwd: fixture.repo, env, stderr: "pipe",
  });
  const diagnostics = transport.stderr;
  diagnostics?.on("data", chunk => { if (process.env.BRIDGE_BENCH_DEBUG === "1") process.stderr.write(chunk); });
  try {
    await client.connect(transport, { timeout: 20000 });
    if (!client.getServerVersion()?.name) throw new Error("Missing MCP initialize response.");
    const elapsedMs = round(performance.now() - started);
    return { client, transport, elapsedMs, spawnMs: transport.spawnMs, initializeRoundTripMs: round(elapsedMs - transport.spawnMs) };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

async function profile(mode, settings, native, guard) {
  const fixture = await makeFixture(settings);
  const samples = [];
  let resourceProfile = null;
  try {
    // Drop the transport and process for every cold sample. OS filesystem caches remain warm.
    for (let i = 0; i < settings.cold; i++) {
      let bridge;
      const start = performance.now();
      try {
        bridge = await openBridge(fixture, native, guard);
        samples.push({ scenario: "initialize", stage: "cold", elapsedMs: bridge.elapsedMs, transportSpawnMs: bridge.spawnMs,
          initializeRoundTripMs: bridge.initializeRoundTripMs, outcome: "completed", matched: true });
      } catch (error) {
        if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(error);
        samples.push({ scenario: "initialize", stage: "cold", elapsedMs: round(performance.now() - start), outcome: "error", matched: false });
      } finally {
        await bridge?.client.close();
      }
    }

    const start = performance.now();
    let bridge;
    let stopSampler;
    const setConcurrency = async args => {
      const result = await bridge.client.callTool({ name: "set_opencode_concurrency", arguments: args });
      if (result.isError) throw new Error("Isolated concurrency setup failed.");
    };
    try {
      bridge = await openBridge(fixture, native, guard);
      stopSampler = sampleProcessTree(bridge.transport, fixture.env, settings.resources);
      const run = scenarios({ ...bridge, fixture, settings });
      for (const scenario of settings.scenarios) {
        if (scenario === "history") {
          await bridge.client.callTool({ name: "list_agent_locks", arguments: { cwd: fixture.historyRepo } });
          await seedHistory(fixture, settings.history);
        }
        if (scenario === "slot") await setConcurrency({ providerLimit: 1, queueParallelLimit: 2 });
        try {
          samples.push(await run(scenario, "first"));
          for (let i = 0; i < settings.warmup; i++) samples.push(await run(scenario, "warmup"));
          for (let i = 0; i < settings.samples; i++) samples.push(await run(scenario, "warm"));
        } finally {
          if (scenario === "slot") await setConcurrency({ reset: true });
        }
      }
    } catch (error) {
      if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(error);
      samples.push({ scenario: "session", stage: "first", elapsedMs: round(performance.now() - start), outcome: "error", matched: false });
    } finally {
      resourceProfile = stopSampler ? await stopSampler() : null;
      await bridge?.client.close();
    }
    const environment = { platform: process.platform, osRelease: release(), arch: process.arch, node: process.version,
      git: fixture.gitVersion, cpuCount: availableParallelism(),
      commit: await fixture.gitAt(source, "rev-parse", "HEAD"), dirty: Boolean(await fixture.gitAt(source, "status", "--porcelain")) };
    return { environment, mode, native: { stdio: Boolean(native), coreSha256: native?.sha256 || null, windowsGuardSha256: guard?.sha256 || null },
      resourceProfile, summaries: summarize(samples.filter(sample => sample.stage !== "warmup")), samples };
  } finally { await disposeFixture(fixture); }
}

const options = Object.fromEntries([...Object.keys(dimensions), "mode", "rust-core", "windows-guard", "scenarios", "out"]
  .map(name => [name, { type: "string" }]));
options.resources = { type: "boolean" };
options.help = { type: "boolean" };
const { values, positionals } = parseArgs({ options, allowPositionals: true });

async function output(report) {
  const text = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(values.out, text);
  else process.stdout.write(text);
}

async function main() {
  if (values.help) {
    process.stdout.write("Run: node bin/bridge-benchmark.js [--mode node|rust|both] [--rust-core FILE] [--windows-guard FILE]\n"
      + "     [--cold N] [--warmup N] [--samples N] [--scenarios NAME,NAME] [--resources] [--out FILE]\n"
      + "Compare commits: node bin/bridge-benchmark.js compare BASELINE.json CANDIDATE.json [--out FILE]\n"
      + "Scenarios: " + knownScenarios.join(", ") + "\n");
    return;
  }
  if (positionals[0] === "compare" && positionals.length === 3) {
    await output(compareReports(...await Promise.all(positionals.slice(1).map(async file => JSON.parse(await readFile(file, "utf8"))))));
    return;
  }
  if (positionals.length) throw new Error("Unexpected positional arguments. Use --help.");
  const numbers = {};
  for (const [name, [fallback, min, max]] of Object.entries(dimensions)) {
    const value = Number(values[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid benchmark setting: " + name);
    numbers[name] = value;
  }
  const { "delay-ms": providerDelayMs, "queue-hold-ms": queueHoldMs, ...parameters } = numbers;
  const settings = { ...parameters, providerDelayMs, queueHoldMs, resources: values.resources || false,
    scenarios: values.scenarios?.split(",") || knownScenarios };
  if (settings.scenarios.some(name => !knownScenarios.includes(name)) || new Set(settings.scenarios).size !== settings.scenarios.length) {
    throw new Error("Unknown or duplicate benchmark scenario.");
  }
  const mode = values.mode || "node";
  if (!["node", "rust", "both"].includes(mode)) throw new Error("Choose node, rust, or both.");
  const native = mode === "node" ? null : await binary(values["rust-core"], "Rust core");
  const guard = native && process.platform === "win32" ? await binary(values["windows-guard"], "Windows process guard") : null;

  const modes = mode === "both" ? ["node", "rust"] : [mode];
  const runs = [];
  let environment;
  for (const name of modes) {
    const { environment: observed, ...run } = await profile(name, settings, name === "rust" ? native : null, name === "rust" ? guard : null);
    environment ??= observed;
    runs.push(run);
  }
  const report = { version: 1, environment, settings, runs, equivalent: null };
  let ok = runs.every(run => run.samples.every(sample => sample.matched));
  if (runs.length === 2) {
    try { assertEquivalent(...runs); report.equivalent = true; }
    catch (error) {
      if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(error);
      report.equivalent = false;
      ok = false;
    }
  }
  await output(report);
  if (!ok) process.exitCode = 1;
}
await main().catch(error => {
  // Report only a fixed message by default. Local diagnostic mode is separate from the JSON report.
  if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(error);
  else console.error("Bridge benchmark could not finish. Use --help or enable local diagnostics with BRIDGE_BENCH_DEBUG=1.");
  process.exitCode = 1;
});
