// Parity between the JavaScript existing-record update and the native CAS.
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
    jobId: "job-1", cwd: "root", status: "running", agent: "builder", mode: "write",
    createdAt, startedAt: "2026-01-01T00:00:01.000Z", finishedAt: "",
    idempotencyKey: "key-1", requestFingerprint: "fp-1", requestEncrypted: "request-cipher",
    ownerInstanceId: "bridge-test", ownerProcessId: 42, ownerGeneration: "gen-1",
    heartbeatAt: "2026-01-01T00:00:02.000Z", leaseExpiresAt: lease,
    cancellationRequested: false, cancellationRequestedAt: "", childProcessId: 0,
    childProcessStartedAt: "", revision: 2, task: "Synthetic update task", lockMode: "none",
    lockedPaths: [], allowedEdits: [], scopeContract: null, workerProfileBinding: null,
    ...overrides,
  };
}

function createDatabase(dbPath, { revision = 2, summaryRevision = revision, heartbeat = "2026-01-01T00:00:02.000Z",
  cancellation = "" } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
      mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
      owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
      heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
      child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
      idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);
    CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
    INSERT INTO bridge_instances VALUES ('bridge-test', '${lease}');`);
  db.prepare(`INSERT INTO opencode_jobs VALUES ('job-1', 'root', 'running', 'builder', 'write',
    ?, '2026-01-01T00:00:01.000Z', '', ?, 'bridge-test', 42, 'gen-1', ?,
    ?, ?, ?, 0, '', ?, 'key-1', 'request-cipher', NULL)`)
    .run(createdAt, JSON.stringify({ revision: summaryRevision, status: "running" }),
      heartbeat, heartbeat, lease, cancellation, revision);
  db.close();
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
  return db;
}

function runtime({ dbPath, adapter = null }) {
  return createQueueStoreRuntime({
    CONFIG: { queueResultMaxChars: 12_000, maxSnapshotFileBytes: 1_000_000, stateDbMaxBytes: 2_000_000_000 },
    BRIDGE_INSTANCE_ID: "bridge-test", QUEUE_JOBS: new Map(),
    queueRunStage: () => "running",
    truncateResultText: (text, limit) => String(text).slice(0, limit),
    truncateText: (text, limit) => String(text).slice(0, limit),
    encryptIntegrationJournalBytes: async () => "journal-cipher",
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

test("native existing-record update matches the JavaScript CAS", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jsPath = path.join(root, "js.sqlite");
  const rustPath = path.join(root, "rust.sqlite");
  createDatabase(jsPath); createDatabase(rustPath);
  const expected = await runtime({ dbPath: jsPath }).persistQueueRecord(record());
  const actual = await runtime({ dbPath: rustPath, adapter: native }).persistQueueRecord(record());
  assert.deepEqual(actual, expected);
  assert.equal(actual.persisted, true);
  assert.equal(actual.revision, 3);
  assert.deepEqual(row(rustPath), row(jsPath));
});

test("heartbeat-only advance and stale revisions agree", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const jsHeartbeatPath = path.join(root, "js-heartbeat.sqlite");
  const rustHeartbeatPath = path.join(root, "rust-heartbeat.sqlite");
  createDatabase(jsHeartbeatPath, { revision: 3, summaryRevision: 2, heartbeat: "2026-01-01T00:00:05.000Z" });
  createDatabase(rustHeartbeatPath, { revision: 3, summaryRevision: 2, heartbeat: "2026-01-01T00:00:05.000Z" });
  const jsHeartbeat = await runtime({ dbPath: jsHeartbeatPath }).persistQueueRecord(record({ revision: 2 }));
  const rustHeartbeat = await runtime({ dbPath: rustHeartbeatPath, adapter: native }).persistQueueRecord(record({ revision: 2 }));
  assert.deepEqual(rustHeartbeat, jsHeartbeat);
  assert.equal(rustHeartbeat.revision, 4);
  assert.deepEqual(row(rustHeartbeatPath), row(jsHeartbeatPath));

  const jsStalePath = path.join(root, "js-stale.sqlite");
  const rustStalePath = path.join(root, "rust-stale.sqlite");
  createDatabase(jsStalePath); createDatabase(rustStalePath);
  const jsStale = await runtime({ dbPath: jsStalePath }).persistQueueRecord(record({ revision: 1 }));
  const rustStale = await runtime({ dbPath: rustStalePath, adapter: native }).persistQueueRecord(record({ revision: 1 }));
  assert.deepEqual(rustStale, jsStale);
  assert.deepEqual(rustStale, { persisted: false, status: "running", revision: 2 });
  assert.deepEqual(row(rustStalePath), row(jsStalePath));
});

test("terminal statuses stay on the terminal path", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  let prepareCalls = 0;
  const spy = { ...native, prepareQueueUpdate: async (args) => { prepareCalls += 1; return native.prepareQueueUpdate(args); } };
  const result = await runtime({ dbPath, adapter: spy }).persistQueueRecord(record({
    status: "failed", errorType: "agent_timeout", finishedAt: "2026-01-01T00:00:05.000Z",
  }));
  assert.equal(result.persisted, true);
  assert.equal(prepareCalls, 0);
  assert.equal(row(dbPath).status, "failed");
});

test("heartbeat between native prepare and commit preserves a launch identity update", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-update-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  let attempts = 0;
  const adapter = { ...native, async commitQueueUpdate(request) {
    attempts += 1;
    const db = open(dbPath);
    try { db.prepare("UPDATE opencode_jobs SET revision = 3 WHERE job_id = 'job-1'").run(); }
    finally { db.close(); }
    return native.commitQueueUpdate(request);
  } };
  const job = record({ childProcessId: 321, childProcessStartedAt: "2026-01-01T00:00:05.000Z" });
  const outcome = await runtime({ dbPath, adapter }).persistQueueRecord(job);
  assert.equal(attempts, 1);
  assert.deepEqual(outcome, { persisted: true, status: job.status, revision: 4 });
  assert.equal(row(dbPath).child_process_id, 321);
  assert.equal(row(dbPath).revision, 4);
});

test("cancellation loses the update and malformed native replies fall back", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jsPath = path.join(root, "js-cancel.sqlite");
  const rustPath = path.join(root, "rust-cancel.sqlite");
  createDatabase(jsPath, { cancellation: "2026-01-01T00:00:04.000Z" });
  createDatabase(rustPath, { cancellation: "2026-01-01T00:00:04.000Z" });
  const jsRecord = record();
  const rustRecord = record();
  const expected = await runtime({ dbPath: jsPath }).persistQueueRecord(jsRecord);
  const actual = await runtime({ dbPath: rustPath, adapter: native }).persistQueueRecord(rustRecord);
  assert.deepEqual(actual, expected);
  assert.equal(actual.persisted, false);
  assert.equal(rustRecord.cancellationRequested, true);
  assert.deepEqual(row(rustPath), row(jsPath));

  const fallbackPath = path.join(root, "fallback.sqlite");
  createDatabase(fallbackPath);
  const malformed = createQueueRequeueNative({ runNativeCore: async () => ({ ok: true, outcome: "ready" }) });
  const accepted = await runtime({ dbPath: fallbackPath, adapter: malformed }).persistQueueRecord(record());
  assert.equal(accepted.persisted, true);
  assert.equal(accepted.revision, 3);
  assert.equal(row(fallbackPath).revision, 3);
});
