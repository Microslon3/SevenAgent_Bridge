import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createQueueLeaseRuntime } from "../lib/queue/leases.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const binary = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const core = createNativeCoreRunner({ rustCore: binary, runCommand, reuseProcess: true });
const operation = "--queue-heartbeat-v1";
const at = delta => new Date(Date.now() + delta).toISOString();

async function fixture(t, { runNativeCore, mode = "sqlite", seed = 0 } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "rust-heartbeat-"));
  const file = path.join(temp, "fixture.sqlite");
  const db = new DatabaseSync(file);
  const logs = [];
  const jobs = new Map();
  const pipelines = new Map();
  const listed = [];
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "local", CONFIG: { queueLeaseMs: 60_000, queueHeartbeatMs: 2_500, queueStaleAfterMs: 120_000 },
    KNOWN_STATE_DB_PATHS: new Set(), QUEUE_JOBS: jobs, PIPELINE_RUNS: pipelines,
    effectiveQueueMode: () => mode, stateDbPath: () => file,
    closeDb: other => other.close(), foreignQueueWorkerPresence: () => true,
    logEvent: (_level, event) => logs.push(event), runNativeCore,
  });
  t.after(async () => {
    for (const record of listed) runtime.clearQueueLeaseFence(record);
    db.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, process_id INTEGER,
      started_at TEXT, heartbeat_at TEXT, lease_expires_at TEXT);
    CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, status TEXT, owner_instance_id TEXT,
      owner_generation TEXT, heartbeat_at TEXT, lease_expires_at TEXT, updated_at TEXT,
      revision INTEGER, record_json TEXT, cancellation_requested_at TEXT);
    CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, status TEXT, owner_instance_id TEXT,
      owner_generation TEXT, owner_heartbeat_at TEXT, owner_lease_expires_at TEXT);
  `);
  db.prepare("INSERT INTO bridge_instances VALUES ('old', 1, ?, ?, ?)").run(at(-999_000), at(-400_000), at(-200_000));
  const insert = db.prepare("INSERT INTO opencode_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const setupJob = (id, status, options = {}) => {
    const { owner = "local", generation = "gen", expiry = at(30_000), revision = 7, cancelled = "" } = options;
    insert.run(id, status, owner, generation, at(-5000), expiry, at(-5000), revision,
      JSON.stringify({ fixture: true }), cancelled);
    const record = {
      jobId: id, status: options.localStatus || status, ownerInstanceId: "local", ownerGeneration: "gen",
      revision: 7, heartbeatAt: at(-5000), leaseExpiresAt: expiry, abortController: new AbortController(),
      cwd: "fixture-cwd", request: { continueWorktree: true },
      providerWaitInfo: { waiting: true, phase: "fixture" },
    };
    jobs.set(id, record);
    listed.push(record);
  };
  setupJob("running", "running", seed % 4 === 2 ? { owner: "foreign" } : {});
  setupJob("queued", seed % 2 ? "blocked" : "pending", { expiry: at(-1), revision: seed % 5 === 3 ? 8 : 7 });
  setupJob("cancel", "running", { cancelled: at(-1000) });
  setupJob("terminal", "completed", { localStatus: "running" });
  db.prepare("INSERT INTO opencode_pipelines VALUES ('pipeline', 'running', 'local', ?, ?, ?)")
    .run(seed % 3 === 2 ? "foreign" : "pipeline-gen", at(-5000), at(-1));
  pipelines.set("pipeline", {
    pipelineId: "pipeline", status: "running", ownerInstanceId: "local", ownerGeneration: "pipeline-gen", cwd: "fixture-cwd",
  });
  const persistent = () => ({
    jobs: db.prepare("SELECT * FROM opencode_jobs ORDER BY job_id").all(),
    pipelines: db.prepare("SELECT * FROM opencode_pipelines ORDER BY pipeline_id").all(),
    instances: db.prepare("SELECT * FROM bridge_instances ORDER BY instance_id").all(),
  });
  const projection = () => ({
    jobs: [...jobs.values()].map(({ jobId, revision, heartbeatAt, leaseExpiresAt, queueOwnershipLost, cancellationRequested,
      cancellationRequestedAt, queuePublishedWaitInfo, abortController }) => ({
      jobId, revision, heartbeatAt, leaseExpiresAt, queueOwnershipLost, cancellationRequested, cancellationRequestedAt,
      queuePublishedWaitInfo, aborted: abortController.signal.aborted,
    })),
    pipelines: [...pipelines.values()],
  });
  return { db, runtime, jobs, pipelines, logs, persistent, projection };
}

test("a native heartbeat matches Node on 24 paired job, pipeline and memory-mode fixtures", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(Date.now() + 120_000) });
  for (let seed = 0; seed < 24; seed++) {
    const mode = seed % 6 === 5 ? "memory" : "sqlite";
    const seen = [];
    const legacy = await fixture(t, { mode, seed });
    const native = await fixture(t, { mode, seed, runNativeCore: async (flag, input) => {
      const result = await core(flag, input);
      seen.push([flag, result?.status]);
      return result;
    } });
    await legacy.runtime.heartbeatKnownQueueState();
    await native.runtime.heartbeatKnownQueueState();
    assert.deepEqual(seen, [[operation, "committed"]], String(seed));
    assert.deepEqual(native.persistent(), legacy.persistent(), String(seed));
    assert.deepEqual(native.projection(), legacy.projection(), String(seed));
  }
});

test("coalesced ticks recover one committed batch when the native reply is lost", async (t) => {
  let entered, resume, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const released = new Promise(resolve => { resume = resolve; });
  const f = await fixture(t, { runNativeCore: async (flag, input) => {
    calls++;
    const reply = await core(flag, input);
    entered(reply?.status);
    await released;
    return null;
  } });
  const first = f.runtime.heartbeatKnownQueueState();
  const outcome = await Promise.race([started, Promise.resolve(first).then(() => "did-not-dispatch")]);
  try {
    assert.equal(outcome, "committed");
    assert.equal(f.runtime.heartbeatKnownQueueState(), first);
  } finally { resume(); }
  await first;
  assert.equal(calls, 1);
  assert.equal(f.jobs.get("running").revision, 8);
  assert.match(f.jobs.get("running").queuePublishedWaitInfo, /fixture/);
});

test("a cancellation written after the commit is observed before resetting the local fence", async (t) => {
  let f;
  let committed;
  f = await fixture(t, { runNativeCore: async (flag, input) => {
    committed = await core(flag, input);
    f.db.prepare("UPDATE opencode_jobs SET cancellation_requested_at = ?, revision = revision + 1 WHERE job_id='running'").run(at(0));
    return committed;
  } });
  await f.runtime.heartbeatKnownQueueState();
  assert.equal(committed?.status, "committed");
  const record = f.jobs.get("running");
  assert.equal(record.cancellationRequested, true);
  assert.equal(record.abortController.signal.aborted, true);
  assert.equal(record.revision, 9);
});

test("a pipeline write failure rolls back the instance and all queue renewals", async (t) => {
  let called = false;
  const f = await fixture(t, { runNativeCore: async (flag, input) => {
    called = true;
    return await core(flag, input);
  } });
  f.db.exec("CREATE TRIGGER reject_batch BEFORE UPDATE ON opencode_pipelines BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  const before = f.persistent();
  await f.runtime.heartbeatKnownQueueState();
  assert.equal(called, true);
  assert.deepEqual(f.persistent(), before);
  assert.ok(f.logs.includes("queue.heartbeat_failed"));
});

test("the reply uses a newer owned row without publishing older wait metadata", async (t) => {
  let f;
  f = await fixture(t, { runNativeCore: async (flag, input) => {
    const reply = await core(flag, input);
    const time = at(500);
    f.db.prepare(`UPDATE opencode_jobs SET heartbeat_at = ?, lease_expires_at = ?,
      revision = revision + 1 WHERE job_id = 'running'`).run(time, at(61_000));
    f.jobs.get("running").queuePublishedWaitInfo = "newer-publication";
    return reply;
  } });
  await f.runtime.heartbeatKnownQueueState();
  const record = f.jobs.get("running");
  assert.equal(record.revision, 9);
  assert.equal(record.queuePublishedWaitInfo, "newer-publication");
  assert.equal(record.heartbeatAt, f.db.prepare("SELECT heartbeat_at FROM opencode_jobs WHERE job_id='running'").get().heartbeat_at);
});

test("a newer process heartbeat does not suppress valid job and pipeline renewals", async (t) => {
  let f;
  let newerHeartbeat;
  f = await fixture(t, { runNativeCore: async (flag, input) => {
    const request = JSON.parse(input);
    newerHeartbeat = new Date(Date.parse(request.heartbeatAt) + 60).toISOString();
    const expiry = new Date(Date.parse(request.expiresAt) + 60).toISOString();
    f.db.prepare("INSERT INTO bridge_instances VALUES ('local', ?, ?, ?, ?)")
      .run(process.pid, request.heartbeatAt, newerHeartbeat, expiry);
    return await core(flag, input);
  } });
  await f.runtime.heartbeatKnownQueueState();
  assert.equal(f.jobs.get("running").revision, 8);
  assert.equal(f.jobs.get("running").queueOwnershipLost, undefined);
  assert.ok(f.pipelines.get("pipeline").ownerHeartbeatAt);
  assert.equal(f.db.prepare("SELECT heartbeat_at FROM bridge_instances WHERE instance_id='local'").get().heartbeat_at, newerHeartbeat);
});
