// Compare the Node recovery path shared by the native planner and the Node fallback.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { digest, percentile } from "./metrics.js";

const { values } = parseArgs({ options: {
  source: { type: "string", default: process.cwd() },
  samples: { type: "string", default: "15" },
  out: { type: "string" },
} });
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples >= 3 && samples <= 100, "--samples must be between 3 and 100");
assert.equal(typeof global.gc, "function", "Run with node --expose-gc to measure retained fixture heap consistently.");
const now = Date.UTC(2026, 0, 1);
const earlier = new Date(now - 600_000).toISOString();
const later = new Date(now + 600_000).toISOString();
const request = "E".repeat(65_555);
const record = JSON.stringify({ fixture: "S".repeat(8207) });
const terminal = 50_000;

function measuredConnection(db, metrics) {
  function sampleHeap() {
    metrics.peakHeapUsedBytes = Math.max(metrics.peakHeapUsedBytes, process.memoryUsage().heapUsed);
  }
  return {
    exec(sql) {
      metrics.statements++;
      db.exec(sql);
      sampleHeap();
    },
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        all(...args) {
          metrics.statements++;
          const rows = statement.all(...args);
          sampleHeap();
          for (const row of rows) {
            metrics.recordJsonBytes += Buffer.byteLength(row.record_json ?? "");
            metrics.ciphertextBytes += Buffer.byteLength(row.request_encrypted ?? "");
          }
          return rows;
        },
        get(...args) {
          metrics.statements++;
          const row = statement.get(...args);
          sampleHeap();
          return row;
        },
        run(...args) {
          metrics.statements++;
          const result = statement.run(...args);
          sampleHeap();
          return result;
        },
      };
    },
  };
}

function seedJobs(db, prefix, count, status, expired = 0) {
  const insert = db.prepare(`INSERT INTO opencode_jobs
    (job_id, status, agent, mode, created_at, record_json, request_encrypted,
     owner_instance_id, owner_generation, lease_expires_at, heartbeat_at, revision)
    VALUES (?, ?, 'fixture', 'read', ?, ?, ?, 'foreign', 'generation', ?, ?, 1)`);
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < count; i++) {
    insert.run(`${prefix}-${i}`, status, earlier, status === "running" ? record : "{}",
      status === "running" ? request : null, i < expired ? earlier : later, earlier);
  }
  db.exec("COMMIT");
}

async function measure(db, reconcile, localJobs, active, expired, tracked = 0) {
  seedJobs(db, "active", active, "running", expired);
  for (let i = expired; i < expired + tracked; i++) localJobs.set(`active-${i}`, {});
  const reset = db.prepare(`
    UPDATE opencode_jobs SET status='running', finished_at=NULL, updated_at=NULL, record_json=?,
      heartbeat_at=?, lease_expires_at=?, revision=1 WHERE status='interrupted'
  `);
  const readResult = db.prepare("SELECT job_id, status, revision, record_json FROM opencode_jobs WHERE job_id LIKE 'active-%' ORDER BY job_id");
  const restore = () => { if (expired) reset.run(record, earlier, earlier); };
  for (let i = 0; i < 3; i++) {
    assert.equal(reconcile(db, now).length, expired);
    restore();
  }

  global.gc();
  const heapBeforeBytes = process.memoryUsage().heapUsed;
  const work = { statements: 0, recordJsonBytes: 0, ciphertextBytes: 0, heapBeforeBytes, peakHeapUsedBytes: heapBeforeBytes };
  const ids = reconcile(measuredConnection(db, work), now);
  assert.equal(ids.length, expired);
  // Hash row state outside the measurement and omit ordering between equal-priority jobs.
  const resultSha256 = digest({ ids: ids.toSorted(), rows: readResult.all() });
  restore();

  const latency = [];
  const lag = [];
  for (let i = 0; i < samples; i++) {
    const timerStarted = performance.now();
    const timer = new Promise(resolve => setTimeout(() => resolve(Math.max(0, performance.now() - timerStarted - 1)), 1));
    const started = performance.now();
    const recovered = reconcile(db, now);
    latency.push(performance.now() - started);
    lag.push(await timer);
    assert.equal(recovered.length, expired);
    restore();
  }
  localJobs.clear();
  db.exec("DELETE FROM opencode_jobs WHERE job_id LIKE 'active-%'");
  return { active, expired, tracked, samples, resultSha256, work: { ...work,
    heapGrowthBytes: work.peakHeapUsedBytes - work.heapBeforeBytes },
    latencyP50Ms: percentile(latency, 0.5), latencyP95Ms: percentile(latency, 0.95),
    timerDelayP50Ms: percentile(lag, 0.5), timerDelayP95Ms: percentile(lag, 0.95) };
}

const source = await realpath(values.source);
const scratch = await mkdtemp(path.join(await realpath(tmpdir()), "queue-recovery-bench-"));
try {
  const cwd = path.join(scratch, "repo");
  const configHome = path.join(scratch, "config");
  const stateDir = path.join(scratch, "state");
  await Promise.all([mkdir(cwd), mkdir(configHome)]);
  process.argv.push("--self-test");
  Object.assign(process.env, {
    XDG_CONFIG_HOME: configHome,
    CODEX_OPENCODE_QUEUE_MODE: "sqlite",
    CODEX_OPENCODE_LOG_LEVEL: "off",
    CODEX_OPENCODE_QUEUE_HEARTBEAT_MS: "600000",
    CODEX_OPENCODE_STATE_DIR: stateDir,
  });
  const { __selfTest: { internals: I, hooks } } = await import(pathToFileURL(path.join(source, "server.js")).href);
  const { createQueueLeaseRuntime } = await import(pathToFileURL(path.join(source, "lib", "queue", "leases.js")).href);
  hooks.stateDirectoryOverride = stateDir;
  const localJobs = new Map();
  const { reconcileStaleQueueRecords: reconcile } = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: I.BRIDGE_INSTANCE_ID, CONFIG: I.CONFIG, QUEUE_JOBS: localJobs,
    logEvent: () => {}, propagatePipelineTerminalInTransaction: () => {}, scheduleQueueRetryPolicy: () => {},
  });
  const db = await I.openLockDb(cwd);
  const cases = [];
  try {
    seedJobs(db, "terminal", terminal, "completed");
    for (const active of [1, 300, 1000]) cases.push(await measure(db, reconcile, localJobs, active, 1));
    cases.push(await measure(db, reconcile, localJobs, 300, 0, 300));
    cases.push(await measure(db, reconcile, localJobs, 300, 300));
  } finally { db.close(); }
  const report = { version: 1, platform: process.platform, arch: process.arch, node: process.version,
    terminal, requestBytes: Buffer.byteLength(request), recordBytes: Buffer.byteLength(record), cases };
  const json = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(values.out, json);
  else process.stdout.write(json);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
