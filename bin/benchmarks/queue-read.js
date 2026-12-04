// Compare the same warmed SQLite history query against two Bridge checkouts.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { digest, percentile } from "./metrics.js";
import { startQueueBenchmarkWriter } from "./sqlite-contention.js";

const { values } = parseArgs({ options: {
  source: { type: "string", default: process.cwd() },
  samples: { type: "string", default: "80" },
  out: { type: "string" },
} });
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples >= 3 && samples <= 200, "--samples must be between 3 and 200");
const source = await realpath(values.source);
const scratch = await mkdtemp(path.join(await realpath(tmpdir()), "queue-bench-"));

// Instrument constructor calls in the production state opener, including read-only handles.
// The observer, fixture and writer connections are outside this module scope.
const opens = { readOnly: 0, writable: 0 };
globalThis.bridgeBenchmarkSqliteOpens = opens;
const instrumentedSqlite = "data:text/javascript," + encodeURIComponent(`
  import { DatabaseSync as SQLite } from "node:sqlite";
  export class DatabaseSync extends SQLite {
    constructor(filename, ...options) {
      super(filename, ...options);
      globalThis.bridgeBenchmarkSqliteOpens[options[0]?.readOnly ? "readOnly" : "writable"]++;
    }
  }
`);
register("data:text/javascript," + encodeURIComponent(`
  let settings;
  export function initialize(data) { settings = data; }
  export function resolve(specifier, context, nextResolve) {
    if (specifier === "node:sqlite" && context.parentURL === settings.databaseUrl) {
      return { url: settings.instrumentedSqlite, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
`), {
  data: { databaseUrl: pathToFileURL(path.join(source, "lib", "state", "database.js")).href, instrumentedSqlite },
});

async function measure(observer, read, count, writerPath) {
  const latency = [];
  let readsWithCommits = 0;
  let readsWhileWriterLocked = 0;
  const version = observer.prepare("PRAGMA data_version");
  let dataVersion = version.get().data_version;
  let observedDataVersionIncrements = 0;
  opens.readOnly = opens.writable = 0;
  const lag = monitorEventLoopDelay({ resolution: 10 });
  let resultSha256;
  lag.enable();
  try {
    await delay(25);
    for (let i = 0; i < count; i++) {
      const writer = writerPath && await startQueueBenchmarkWriter(writerPath, 450);
      try {
        const started = performance.now();
        const result = await read();
        latency.push(performance.now() - started);
        if (writer?.locked()) readsWhileWriterLocked++;
        const current = version.get().data_version;
        if (current !== dataVersion) readsWithCommits++;
        observedDataVersionIncrements += current - dataVersion;
        dataVersion = current;
        assert.equal(result.total, 5000);
        assert.equal(result.records.length, 100);
        const sha256 = digest(result.records.map(record => [record.jobId, record.status, record.revision]));
        resultSha256 ??= sha256;
        assert.equal(sha256, resultSha256);
      } finally { await writer?.close(); }
      await delay(2);
    }
    await delay(25);
  } finally { lag.disable(); }
  assert.equal(opens.readOnly + opens.writable, count);
  return {
    reads: count, opens: { ...opens }, readsWithCommits, observedDataVersionIncrements,
    resultSha256, p50Ms: percentile(latency, 0.5), p95Ms: percentile(latency, 0.95),
    eventLoopDelayP95Ms: lag.percentile(95) / 1e6,
    eventLoopDelayMaxMs: lag.max / 1e6,
    ...(writerPath ? { writerHoldMs: 450, readsWhileWriterLocked } : {}),
  };
}

try {
  const cwd = path.join(scratch, "repo");
  const configHome = path.join(scratch, "config");
  await Promise.all([mkdir(cwd), mkdir(configHome)]);
  process.argv.push("--self-test");
  Object.assign(process.env, {
    XDG_CONFIG_HOME: configHome,
    CODEX_OPENCODE_QUEUE_MODE: "sqlite",
    CODEX_OPENCODE_STATE_DIR: path.join(scratch, "state"),
  });
  const { __selfTest: { internals: I, hooks } } = await import(pathToFileURL(path.join(source, "server.js")).href);
  hooks.stateDirectoryOverride = path.join(scratch, "state");
  const report = await I.withProjectRootCache(async () => {
    const seed = await I.openLockDb(cwd);
    try {
      const insert = seed.prepare(`INSERT INTO opencode_jobs
        (job_id, cwd, status, agent, mode, created_at, record_json)
        VALUES (?, ?, 'completed', 'fixture', 'read', ?, ?)`);
      seed.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < 5000; i++) {
        const jobId = `fixture-${i}`;
        insert.run(jobId, cwd, new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
          JSON.stringify({ jobId, cwd, status: "completed" }));
      }
      seed.exec("COMMIT");
    } finally { seed.close(); }
    const dbPath = I.stateDbPath(cwd);
    const observer = new DatabaseSync(dbPath);
    try {
      const read = () => I.queryPersistedQueueRecords(cwd, "completed", { limit: 100 });
      for (let i = 0; i < 10; i++) await read();
      const warm = await measure(observer, read, samples);
      const contention = await measure(observer, read, 5, dbPath);
      assert.equal(warm.resultSha256, contention.resultSha256);
      return { version: 1, platform: process.platform, arch: process.arch, node: process.version, history: 5000, warm, contention };
    } finally { observer.close(); }
  });
  const json = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(values.out, json);
  else process.stdout.write(json);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
