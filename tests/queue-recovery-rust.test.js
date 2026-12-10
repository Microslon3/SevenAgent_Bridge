import "./test-env.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createQueueLeaseRuntime } from "../lib/queue/leases.js";
import { isolateBridgeStateDir, makeFlexFixture, removeIsolatedStateDir } from "./flex-fixture.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const binary = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
process.env.CODEX_OPENCODE_RUST_CORE = binary;
process.env.CODEX_OPENCODE_LOG_LEVEL = "off";
process.env.CODEX_OPENCODE_QUEUE_STALE_AFTER_MS = "120000";
process.env.CODEX_OPENCODE_QUEUE_HEARTBEAT_MS = "600000";
process.argv.push("--self-test");
const state = isolateBridgeStateDir("rust-queue-recovery");
const { __selfTest } = await import("../server.js");
const I = __selfTest.internals;
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const core = createNativeCoreRunner({ rustCore: binary, runCommand, reuseProcess: true });
const operation = "--queue-recovery-v1";
const at = (delta, now = clock) => new Date(now + delta).toISOString();
const clock = Date.now();

test.after(() => removeIsolatedStateDir(state));

function insertJob(db, id, status, {
  owner = "foreign", ownerPid = null, generation = "generation", lease = at(-1000), heartbeat = at(-600_000),
  created = at(-600_000), started = at(-600_000),
  requested = "", child = 0, summary = {}, recordJson = JSON.stringify(summary), encrypted = null,
} = {}) {
  db.prepare(`
    INSERT INTO opencode_jobs
      (job_id, cwd, status, agent, mode, created_at, started_at, record_json,
       owner_instance_id, owner_process_id, owner_generation, heartbeat_at, lease_expires_at, cancellation_requested_at,
       child_process_id, child_process_started_at, request_encrypted, revision)
    VALUES (?, 'fixture-cwd', ?, 'fixture', 'read', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 9)
  `).run(id, status, created, started, recordJson, owner, ownerPid, generation,
    heartbeat, lease, requested, child, child ? at(-590_000) : "", encrypted);
}

function installReceiptTrace(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_native_operations (
      attempt_id TEXT PRIMARY KEY, deadline_ms INTEGER NOT NULL, result_json TEXT
    ) WITHOUT ROWID;
    CREATE TABLE native_recovery_commits (receipt TEXT);
    CREATE TRIGGER trace_recovery AFTER UPDATE OF result_json ON queue_native_operations
      WHEN json_type(NEW.result_json, '$.reconciled') = 'array'
    BEGIN INSERT INTO native_recovery_commits VALUES (NEW.result_json); END;
  `);
}

async function fixture(t, name) {
  const f = await makeFlexFixture(__selfTest, name);
  const db = await I.openLockDb(f.repo);
  t.after(async () => { I.closeDb(db); await f.cleanup(); });
  return { ...f, db };
}

function addPipeline(db, id, jobs) {
  db.prepare(`INSERT INTO opencode_pipelines (pipeline_id, status, created_at, updated_at, record_json)
    VALUES (?, 'running', ?, ?, '{}')`).run(id, at(-600_000), at(-600_000));
  const child = db.prepare("INSERT INTO opencode_pipeline_children VALUES (?, ?, ?, ?)");
  jobs.forEach((job, index) => child.run(id, index, job, at(-600_000)));
}

function addLock(db, job, id, expiresAt, generation = "generation") {
  db.prepare(`INSERT INTO locks (normalized_path, owner_agent, run_id, token, lock_mode, expires_at, created_at)
    VALUES (?, 'fixture', ?, 'fixture', 'write', ?, ?)`).run(id + ".txt", id, expiresAt, clock - 600_000);
  db.prepare("INSERT INTO runs (run_id, agent, status, started_at) VALUES (?, 'fixture', 'running', ?)")
    .run(id, clock - 600_000);
  db.prepare("INSERT INTO queue_job_locks VALUES (?, ?, ?)").run(id, job, generation);
}

function seed(db, cancelled) {
  insertJob(db, "abandoned", "running", { requested: cancelled ? at(-1000) : "",
    summary: { lockId: "ordinary", task: "fixture private text" } });
  insertJob(db, "queued-sibling", "held", { encrypted: "opaque", lease: null });
  insertJob(db, "running-sibling", "testing", { lease: at(60_000) });
  addPipeline(db, "parent", ["abandoned", "queued-sibling", "running-sibling"]);
  addLock(db, "abandoned", "ordinary", clock + 1_000_000);
  addLock(db, "abandoned", "crash-association", clock + 1_000_000);
  addLock(db, "abandoned", "quarantine", Number.MAX_SAFE_INTEGER);
  addLock(db, "abandoned", "another-generation", clock + 1_000_000, "new-owner");
  insertJob(db, "legacy", "pending", { owner: null, generation: null, lease: null });
  insertJob(db, "decryptable-unstarted", "pending", { encrypted: "opaque", lease: null });
  insertJob(db, "foreign-live", "validating", { owner: "live" });
  db.prepare("INSERT INTO bridge_instances VALUES ('live', 7, ?, ?, ?)").run(at(-50_000), at(-10), at(60_000));
  insertJob(db, "own-orphan", "running", { owner: I.BRIDGE_INSTANCE_ID, recordJson: "{bad json" });
  insertJob(db, "snapshot-lease", "running", { lease: null, summary: { leaseExpiresAt: at(60_000) } });
  insertJob(db, "canonical-wins", "running", { lease: "invalid", summary: { leaseExpiresAt: at(60_000) } });
  insertJob(db, "snapshot-start-wins", "running", {
    owner: null, generation: null, heartbeat: "", lease: "", started: "", created: at(10),
    summary: { startedAt: at(-600_000), cancellationRequestedAt: at(-10) },
  });
  insertJob(db, "snapshot-start-live", "running", {
    owner: null, generation: null, heartbeat: "", lease: "", started: "",
    summary: { startedAt: at(-10) },
  });
  insertJob(db, "empty-request", "pending", { encrypted: "" });
  insertJob(db, "nul-request", "pending", { encrypted: "\0" });
  insertJob(db, "blob-request", "pending", { encrypted: Buffer.alloc(0) });
  insertJob(db, "invalid-lease-recent-heartbeat", "testing", { lease: "invalid", heartbeat: at(-10) });
}

const snapshot = db => ({
  jobs: db.prepare("SELECT * FROM opencode_jobs ORDER BY job_id").all(),
  pipelines: db.prepare("SELECT * FROM opencode_pipelines ORDER BY pipeline_id").all(),
  locks: db.prepare("SELECT * FROM locks ORDER BY run_id").all(),
  runs: db.prepare("SELECT * FROM runs ORDER BY run_id").all(),
  associations: db.prepare("SELECT * FROM queue_job_locks ORDER BY lock_id").all(),
});

test("Rust and Node commit the same interruption or cancellation, pipeline and lock changes", async (t) => {
  for (const cancelled of [false, true]) {
    const legacy = await fixture(t, "recovery-node-" + cancelled);
    const native = await fixture(t, "recovery-rust-" + cancelled);
    seed(legacy.db, cancelled);
    seed(native.db, cancelled);
    installReceiptTrace(native.db);
    const expected = I.reconcileStaleQueueRecords(legacy.db, clock);
    assert.deepEqual(new Set(expected), new Set([
      "abandoned", "legacy", "own-orphan", "canonical-wins", "snapshot-start-wins", "empty-request",
    ]));
    assert.deepEqual(await I.recoverStaleQueueRecords(native.db, clock), expected);
    const receipt = JSON.parse(native.db.prepare("SELECT receipt FROM native_recovery_commits").get().receipt);
    assert.equal(receipt.status, "committed");
    assert.deepEqual(receipt.reconciled, expected);
    assert.equal(receipt.lockReleases.length, 2);
    const actual = snapshot(native.db);
    assert.deepEqual(actual, snapshot(legacy.db));
    assert.equal(actual.pipelines[0].status, cancelled ? "cancelled" : "failed");
    assert.equal(actual.jobs.find(row => row.job_id === "snapshot-start-wins").status, "cancelled");
    assert.deepEqual(actual.locks.map(row => row.run_id), ["another-generation", "quarantine"]);
    const record = JSON.parse(actual.jobs.find(row => row.job_id === "abandoned").record_json);
    assert.equal(record.orphanChildProcessAlive, false);
    assert.equal(record.task, undefined);
    assert.equal(record.taskSha256.length, 64);
  }
});

test("an observed live orphan retains its scope with a native v1 helper enabled", async t => {
  const { db } = await fixture(t, "recovery-live-orphan");
  insertJob(db, "abandoned", "running", { child: process.pid, summary: { lockId: "ordinary" } });
  addLock(db, "abandoned", "ordinary", clock + 1_000_000);
  addLock(db, "abandoned", "association", clock + 1_000_000);
  addLock(db, "abandoned", "other-generation", clock + 1_000_000, "new-owner");
  installReceiptTrace(db);
  const kill = process.kill;
  let probes = 0;
  process.kill = (pid, signal) => {
    if (pid === process.pid && signal === 0 && ++probes > 1) {
      throw Object.assign(new Error("the fixture root exited"), { code: "ESRCH" });
    }
    return kill(pid, signal);
  };
  try { assert.deepEqual(await I.recoverStaleQueueRecords(db, clock), ["abandoned"]); }
  finally { process.kill = kill; }
  assert.ok(probes > 0);
  assert.deepEqual(await I.recoverStaleQueueRecords(db, clock), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM native_recovery_commits").get().n, 0);
  const actual = snapshot(db);
  assert.deepEqual(actual.locks.map(row => [row.run_id, row.expires_at]), [
    ["association", Number.MAX_SAFE_INTEGER], ["ordinary", Number.MAX_SAFE_INTEGER],
    ["other-generation", clock + 1_000_000],
  ]);
  assert.equal(JSON.parse(actual.jobs[0].record_json).orphanChildProcessId, process.pid);
  assert.equal(actual.associations.length, 3);
});

test("recovery materializes snapshots only for candidates and bounds each batch", async t => {
  const { db } = await fixture(t, "recovery-projection");
  const localJobs = new Map(Array.from({ length: 300 }, (_, i) => [`local-${i}`, {}]));
  const summary = { evidence: "S".repeat(8192) };
  const encrypted = "E".repeat(65_555);
  for (const id of localJobs.keys()) insertJob(db, id, "running", { summary, encrypted, lease: at(60_000) });
  insertJob(db, "fresh-foreign", "testing", { summary, encrypted, lease: at(60_000) });
  insertJob(db, "resumable", "held", { summary, encrypted });

  const materialized = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (/^SELECT\b.*\bFROM\s+opencode_jobs\b/is.test(sql.trim())) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = all(...args);
        materialized.push(rows.map(row => ({ id: row.job_id, snapshot: Object.hasOwn(row, "record_json"),
          ciphertext: Object.hasOwn(row, "request_encrypted") })));
        return rows;
      };
    }
    return statement;
  };
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: localJobs, logEvent: () => {},
    propagatePipelineTerminalInTransaction: () => {},
  });
  assert.deepEqual(runtime.reconcileStaleQueueRecords(db, clock), []);
  assert.equal(materialized.flat().filter(row => row.ciphertext).length, 0);
  assert.equal(materialized.flat().filter(row => row.snapshot).length, 0);

  materialized.length = 0;
  const orphans = Array.from({ length: 130 }, (_, i) => `orphan-${i}`);
  for (const id of orphans) insertJob(db, id, "running");
  assert.deepEqual(new Set(runtime.reconcileStaleQueueRecords(db, clock)), new Set(orphans));
  assert.equal(materialized.flat().filter(row => row.ciphertext).length, 0);
  const snapshots = materialized.map(rows => rows.filter(row => row.snapshot)).filter(rows => rows.length);
  assert.ok(snapshots.length > 1);
  assert.ok(snapshots.every(rows => rows.length <= 64));
  assert.deepEqual(snapshots.flat().map(row => row.id).sort(), orphans.sort());
});

test("a lost response publishes the durable receipt and retry hook once", async t => {
  const { db } = await fixture(t, "recovery-lost");
  insertJob(db, "abandoned", "running", { encrypted: "opaque", summary: { maxAttempts: 2 } });
  installReceiptTrace(db);
  const scheduled = [];
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: new Map(),
    logEvent: () => {}, scheduleQueueRetryPolicy: (...args) => scheduled.push(args),
    runNativeCore: async (flag, input) => {
      assert.equal(flag, operation);
      assert.equal((await core(flag, input))?.status, "committed");
      return null;
    },
  });
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), ["abandoned"]);
  assert.deepEqual(scheduled, [["fixture-cwd", "abandoned"]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM queue_native_operations").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM native_recovery_commits").get().n, 1);
  assert.equal(JSON.parse(db.prepare("SELECT record_json FROM opencode_jobs").get().record_json).retryDecisionPendingAt, at(0));
});

test("a confirmed drained owner is recovered immediately with fresh job and instance leases", async t => {
  const { db } = await fixture(t, "confirmed-drained-owner");
  const owner = "drained-bridge";
  const ownerPid = 1234;
  const fresh = { owner, ownerPid, lease: at(60_000), heartbeat: at(-10), encrypted: "opaque" };
  db.prepare("INSERT INTO bridge_instances VALUES (?, ?, ?, ?, ?)").run(owner, ownerPid, at(-1000), at(-10), at(60_000));
  insertJob(db, "started", "running", { ...fresh, child: process.pid });
  insertJob(db, "waiting-for-provider", "running", { ...fresh, summary: { maxAttempts: 2 } });
  insertJob(db, "cancel-requested", "running", { ...fresh, requested: at(-10) });
  insertJob(db, "different-owner-pid", "running", { ...fresh, ownerPid: 5678 });
  insertJob(db, "missing-proof", "running", { ...fresh, owner: "foreign" });
  addLock(db, "started", "released", clock + 1_000_000);
  addLock(db, "started", "quarantine", Number.MAX_SAFE_INTEGER);

  const retries = [];
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: new Map(), logEvent: () => {},
    confirmedQueueOwnerExit: (id, pid) => id === owner && pid === ownerPid,
    propagatePipelineTerminalInTransaction: () => {},
    scheduleQueueRetryPolicy: (_cwd, id) => retries.push(id),
    runNativeCore: core,
  });
  assert.deepEqual(new Set(await runtime.recoverStaleQueueRecords(db, clock)),
    new Set(["started", "waiting-for-provider", "cancel-requested"]));
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), []);
  assert.deepEqual(new Set(retries), new Set(["started", "waiting-for-provider"]));
  const actual = snapshot(db);
  const rows = new Map(actual.jobs.map(job => [job.job_id, job]));
  assert.equal(JSON.parse(rows.get("started").record_json).orphanChildProcessAlive, false);
  assert.equal(rows.get("cancel-requested").status, "cancelled");
  assert.equal(rows.get("different-owner-pid").status, "running");
  assert.equal(rows.get("missing-proof").status, "running");
  assert.deepEqual(actual.locks.map(row => row.run_id), ["quarantine"]);
});

test("recovery preserves heartbeat, takeover and cancellation committed while the batch is in flight", async t => {
  const { db } = await fixture(t, "recovery-renewed");
  insertJob(db, "racing", "running");
  insertJob(db, "abandoned", "running");
  insertJob(db, "taken", "running");
  insertJob(db, "cancelled", "running");
  addLock(db, "taken", "takeover-lock", clock + 1_000_000, "new-owner");
  const file = db.prepare("PRAGMA database_list").all().find(row => row.name === "main").file;
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: new Map(), logEvent: () => {},
    runNativeCore: async (flag, input) => {
      const concurrent = new DatabaseSync(file);
      try {
        concurrent.prepare("UPDATE opencode_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE job_id='racing'")
          .run(at(10), at(60_000));
        concurrent.exec("UPDATE opencode_jobs SET owner_generation='new-owner', revision=revision+1 WHERE job_id='taken'");
        concurrent.prepare("UPDATE opencode_jobs SET cancellation_requested_at=?, revision=revision+1 WHERE job_id='cancelled'")
          .run(at(10));
      } finally { concurrent.close(); }
      return core(flag, input);
    },
  });
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), ["abandoned"]);
  const row = db.prepare("SELECT status, revision, lease_expires_at FROM opencode_jobs WHERE job_id='racing'").get();
  assert.equal(row.status, "running");
  assert.equal(row.revision, 9);
  assert.equal(row.lease_expires_at, at(60_000));
  const taken = db.prepare("SELECT status, revision, owner_generation FROM opencode_jobs WHERE job_id='taken'").get();
  assert.equal(taken.status, "running");
  assert.equal(taken.revision, 10);
  assert.equal(taken.owner_generation, "new-owner");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM locks WHERE run_id='takeover-lock'").get().n, 1);
  const cancelled = db.prepare("SELECT status, cancellation_requested_at FROM opencode_jobs WHERE job_id='cancelled'").get();
  assert.equal(cancelled.status, "running");
  assert.equal(cancelled.cancellation_requested_at, at(10));
});

test("a failed pipeline write rolls back the native transaction and leaves no acknowledgement", async t => {
  const { db } = await fixture(t, "recovery-rollback");
  insertJob(db, "abandoned", "running");
  addPipeline(db, "parent", ["abandoned"]);
  addLock(db, "abandoned", "ordinary", clock + 1_000_000);
  installReceiptTrace(db);
  db.exec(`CREATE TRIGGER reject_pipeline BEFORE UPDATE ON opencode_pipelines
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  const before = snapshot(db);
  await assert.rejects(I.recoverStaleQueueRecords(db, clock), /fixture failure/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM queue_native_operations").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM native_recovery_commits").get().n, 0);
});

test("confirmed diagnostic recovery dispatches to Rust, while inspection only reads", async t => {
  const { db, repo, callTool, textOf } = await fixture(t, "recovery-tool");
  insertJob(db, "abandoned", "running");
  installReceiptTrace(db);
  const inspect = textOf(await callTool("inspect_opencode_queue_recovery", { cwd: repo }));
  assert.match(inspect, /read-only inspection/);
  assert.equal(db.prepare("SELECT status FROM opencode_jobs").get().status, "running");
  const recovery = textOf(await callTool("inspect_opencode_queue_recovery", { cwd: repo, reconcileExpired: true }));
  assert.match(recovery, /Reconciled records: abandoned/);
  assert.equal(db.prepare("SELECT status FROM opencode_jobs").get().status, "interrupted");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM native_recovery_commits").get().n, 1);
});

test("fallback revokes a delayed native request before applying the recovery locally", async t => {
  const { db } = await fixture(t, "recovery-fallback");
  insertJob(db, "abandoned", "running");
  let delayed;
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: new Map(), logEvent: () => {},
    propagatePipelineTerminalInTransaction: () => {},
    runNativeCore: async (flag, input) => { delayed = [flag, input]; return null; },
  });
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), ["abandoned"]);
  assert.equal((await core(...delayed))?.status, "unavailable");
  assert.equal(db.prepare("SELECT revision FROM opencode_jobs").get().revision, 10);
});

test("recovery detects legacy sealing even when it does not change the job revision", async t => {
  const { db } = await fixture(t, "recovery-sealing");
  insertJob(db, "abandoned", "running", { summary: { original: true } });
  let seal = true;
  const runtime = createQueueLeaseRuntime({
    BRIDGE_INSTANCE_ID: "self", CONFIG: I.CONFIG, QUEUE_JOBS: new Map(), logEvent: () => {},
    runNativeCore: async (flag, input) => {
      if (seal) {
        db.prepare("UPDATE opencode_jobs SET record_json = ?, result_encrypted = 'sealed'").run('{"newSummary":true}');
        seal = false;
      }
      return core(flag, input);
    },
  });
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), []);
  assert.equal(db.prepare("SELECT revision FROM opencode_jobs").get().revision, 9);
  assert.deepEqual(await runtime.recoverStaleQueueRecords(db, clock), ["abandoned"]);
  const record = JSON.parse(db.prepare("SELECT record_json FROM opencode_jobs").get().record_json);
  assert.equal(record.newSummary, true);
  assert.equal(record.original, undefined);
});

test("startup recovery and the queue timer commit through Rust", async t => {
  const { db, readJob } = await fixture(t, "recovery-entrypoints");
  insertJob(db, "startup-orphan", "running");
  installReceiptTrace(db);
  await I.reconcileQueueStateAtStartup();
  assert.equal(db.prepare("SELECT status FROM opencode_jobs WHERE job_id='startup-orphan'").get().status, "interrupted");
  const live = await I.enqueueQueueJob(readJob({ task: "Timer fixture." }), "", { schedule: false });
  assert.equal(live.ok, true, live.error);
  try {
    insertJob(db, "timer-orphan", "running");
    await I.heartbeatKnownQueueState();
    assert.equal(db.prepare("SELECT status FROM opencode_jobs WHERE job_id='timer-orphan'").get().status, "interrupted");
  } finally {
    const record = I.QUEUE_JOBS.get(live.record.jobId);
    if (record) I.clearQueueLeaseFence(record);
    I.QUEUE_JOBS.delete(live.record.jobId);
  }
  const receipts = db.prepare("SELECT receipt FROM native_recovery_commits ORDER BY rowid").all();
  assert.deepEqual(receipts.map(row => JSON.parse(row.receipt).reconciled), [["startup-orphan"], ["timer-orphan"]]);
});
