// Parity between the JavaScript terminal commit and the native transaction.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createQueueRequeueNative } from "../lib/queue-requeue-native.js";
import { createQueueStoreRuntime } from "../lib/queue/store.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const native = createQueueRequeueNative({ runNativeCore: async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
} });

const createdAt = "2026-01-01T00:00:00.000Z";
const lease = "2999-01-01T00:00:00.000Z";
const columns = "job_id,cwd,status,agent,mode,started_at,finished_at,record_json,owner_instance_id,owner_process_id,owner_generation,heartbeat_at,lease_expires_at,cancellation_requested_at,child_process_id,child_process_started_at,revision,idempotency_key,request_encrypted,result_encrypted";

function record(overrides = {}) {
  return {
    jobId: "job-1", cwd: "root", status: "failed", agent: "builder", mode: "read",
    createdAt, startedAt: "2026-01-01T00:00:01.000Z", finishedAt: "2026-01-01T00:00:03.000Z",
    idempotencyKey: "key-1", requestFingerprint: "fp-1", requestEncrypted: "request-cipher",
    ownerInstanceId: "bridge-test", ownerProcessId: 42, ownerGeneration: "gen-1",
    heartbeatAt: "2026-01-01T00:00:02.000Z", leaseExpiresAt: lease,
    cancellationRequested: false, cancellationRequestedAt: "", childProcessId: 0,
    childProcessStartedAt: "", revision: 2, task: "Synthetic terminal task", lockMode: "none",
    lockedPaths: [], allowedEdits: [], scopeContract: null, workerProfileBinding: null,
    errorType: "agent_timeout", errorReason: "timed out", resultText: "REPORT: synthetic.",
    changedFiles: [], validationResult: null, ...overrides,
  };
}

function createDatabase(dbPath, { status = "running", revision = 2, summaryRevision = revision,
  cancellation = "", heartbeat = "2026-01-01T00:00:02.000Z" } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
      mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
      owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
      heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
      child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
      idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);
    CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
    CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT, created_at TEXT);
    CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, status TEXT, record_json TEXT, revision INTEGER, updated_at TEXT);
    INSERT INTO bridge_instances VALUES ('bridge-test', '${lease}');`);
  db.prepare(`INSERT INTO opencode_jobs VALUES ('job-1', 'root', ?, 'builder', 'read',
    ?, '2026-01-01T00:00:01.000Z', '', ?, 'bridge-test', 42, 'gen-1', ?,
    ?, ?, ?, 0, '', ?, 'key-1', 'request-cipher', NULL)`)
    .run(status, createdAt, JSON.stringify({ revision: summaryRevision, status }),
      heartbeat, heartbeat, lease, cancellation, revision);
  db.close();
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
  return db;
}

function addPipeline(dbPath) {
  const db = open(dbPath);
  db.prepare("INSERT INTO opencode_pipelines (pipeline_id, status, record_json, revision) VALUES ('pipe-1', 'planned', ?, 1)")
    .run(JSON.stringify({ status: "planned" }));
  db.prepare("INSERT INTO opencode_pipeline_children VALUES ('pipe-1', 0, 'job-1', ?)").run(createdAt);
  db.prepare("INSERT INTO opencode_pipeline_children VALUES ('pipe-1', 1, 'job-2', ?)").run(createdAt);
  const sibling = db.prepare(`INSERT INTO opencode_jobs VALUES (?, 'root', ?, 'builder', 'read',
    ?, '2026-01-01T00:00:01.000Z', '', ?, 'bridge-test', 42, 'gen-1', ?,
    ?, ?, '', 0, '', ?, ?, 'request-cipher', NULL)`);
  sibling.run("job-2", "pending", createdAt, JSON.stringify({ revision: 2, status: "pending" }),
    createdAt, lease, lease, 2, "key-2");
  sibling.run("job-3", "running", createdAt, JSON.stringify({ revision: 2, status: "running" }),
    createdAt, lease, lease, 2, "key-3");
  db.close();
}

function runtime({ dbPath, adapter = null }) {
  return createQueueStoreRuntime({
    CONFIG: { queueResultMaxChars: 12_000, maxSnapshotFileBytes: 1_000_000, stateDbMaxBytes: 2_000_000_000 },
    BRIDGE_INSTANCE_ID: "bridge-test", QUEUE_JOBS: new Map(),
    queueRunStage: () => "finished",
    truncateResultText: (text, limit) => String(text).slice(0, limit),
    truncateText: (text, limit) => String(text).slice(0, limit),
    encryptIntegrationJournalBytes: async () => "encrypted-envelope",
    decryptIntegrationJournalBytes: async () => null,
    effectiveQueueMode: () => "sqlite",
    openLockDb: async () => open(dbPath), closeDb: (db) => db.close(),
    stateCapacityError: () => null,
    propagatePipelineTerminalInTransaction: () => null,
    getQueueCancellationTestHook: () => null,
    getQueuePersistTestHook: () => null,
    queueAdmissionNative: adapter,
    nativeStateDbPath: () => dbPath,
  });
}

function row(dbPath, jobId = "job-1") {
  const db = open(dbPath);
  try { return db.prepare(`SELECT ${columns} FROM opencode_jobs WHERE job_id = ?`).get(jobId); }
  finally { db.close(); }
}

async function compare(t, options, recordOverrides, { pipeline = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jsPath = path.join(root, "js.sqlite");
  const rustPath = path.join(root, "rust.sqlite");
  createDatabase(jsPath, options); createDatabase(rustPath, options);
  if (pipeline) { addPipeline(jsPath); addPipeline(rustPath); }
  const expected = await runtime({ dbPath: jsPath }).persistQueueRecord(record(recordOverrides));
  const actual = await runtime({ dbPath: rustPath, adapter: native }).persistQueueRecord(record(recordOverrides));
  assert.deepEqual(actual, expected);
  assert.deepEqual(row(rustPath), row(jsPath));
  if (pipeline) {
    assert.deepEqual(row(rustPath, "job-2"), row(jsPath, "job-2"));
    assert.deepEqual(row(rustPath, "job-3"), row(jsPath, "job-3"));
    const pipelineRow = (dbPath) => {
      const db = open(dbPath);
      try { return db.prepare("SELECT status, record_json, revision FROM opencode_pipelines WHERE pipeline_id = 'pipe-1'").get(); }
      finally { db.close(); }
    };
    assert.deepEqual(pipelineRow(rustPath), pipelineRow(jsPath));
  }
  return actual;
}

test("native terminal commit refreshes the snapshot after heartbeat or cancellation", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-terminal-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requestedAt = "2026-01-01T00:00:04.000Z";
  for (const cancelled of [false, true]) {
    const dbPath = path.join(root, `${cancelled}.sqlite`);
    createDatabase(dbPath);
    let attempts = 0;
    const adapter = { ...native, async commitQueueTerminal(request) {
      attempts += 1;
      const db = open(dbPath);
      try {
        db.prepare("UPDATE opencode_jobs SET cancellation_requested_at = ?, revision = 3 WHERE job_id = 'job-1'")
          .run(cancelled ? requestedAt : "");
      } finally { db.close(); }
      return native.commitQueueTerminal(request);
    } };
    const job = record();
    const outcome = await runtime({ dbPath, adapter }).persistQueueRecord(job);
    assert.equal(attempts, 1);
    assert.equal(outcome.persisted, true);
    assert.equal(outcome.status, cancelled ? "cancelled" : "failed");
    const durable = row(dbPath);
    assert.equal(durable.revision, 4);
    assert.equal(JSON.parse(durable.record_json).revision, durable.revision);
    assert.equal(job.revision, durable.revision);
    if (cancelled) assert.equal(job.cancellationRequestedAt, requestedAt);
  }
});

test("native active terminal commit matches JavaScript", async t => {
  const result = await compare(t, {}, {});
  assert.equal(result.persisted, true);
  assert.equal(result.status, "failed");
});

test("native pre-execution terminal and cancellation envelope match JavaScript", async t => {
  const preExecution = await compare(t, { status: "pending" }, { status: "failed" });
  assert.equal(preExecution.persisted, true);
  assert.equal(preExecution.status, "failed");
  const cancelled = await compare(t, { status: "pending", cancellation: "2026-01-01T00:00:02.500Z" }, { status: "failed" });
  assert.equal(cancelled.persisted, true);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancellationWon, true);
});

test("native active cancellation envelope matches JavaScript", async t => {
  const result = await compare(t, { status: "running", cancellation: "2026-01-01T00:00:02.500Z" }, { status: "completed" });
  assert.equal(result.persisted, true);
  assert.equal(result.status, "cancelled");
  assert.equal(result.cancellationWon, true);
});

test("native terminal commit propagates a pipeline", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  addPipeline(dbPath);
  const result = await runtime({ dbPath, adapter: native }).persistQueueRecord(record());
  assert.equal(result.persisted, true);
  assert.equal(result.status, "failed");
  assert.equal(row(dbPath, "job-2").status, "cancelled");
  const db = open(dbPath);
  try {
    assert.equal(db.prepare("SELECT status FROM opencode_pipelines WHERE pipeline_id = 'pipe-1'").get().status, "failed");
  } finally { db.close(); }
});

test("terminal native fallback and path selection", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  let terminalCalls = 0;
  let updateCalls = 0;
  const spy = {
    ...native,
    prepareQueueTerminal: async (args) => { terminalCalls += 1; return native.prepareQueueTerminal(args); },
    prepareQueueUpdate: async (args) => { updateCalls += 1; return native.prepareQueueUpdate(args); },
  };
  const result = await runtime({ dbPath, adapter: spy }).persistQueueRecord(record({ status: "failed" }));
  assert.equal(result.persisted, true);
  assert.equal(terminalCalls, 1);
  assert.equal(updateCalls, 0);

  const fallbackPath = path.join(root, "fallback.sqlite");
  createDatabase(fallbackPath);
  const malformed = createQueueRequeueNative({ runNativeCore: async () => ({ ok: true, outcome: "ready" }) });
  const fallback = await runtime({ dbPath: fallbackPath, adapter: malformed }).persistQueueRecord(record({ status: "failed" }));
  assert.equal(fallback.persisted, true);
  assert.equal(row(fallbackPath).status, "failed");
});
