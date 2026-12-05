// Parity between the JavaScript queue admission transaction and Rust.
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
const columns = "job_id,cwd,status,agent,mode,created_at,started_at,finished_at,record_json,owner_instance_id,owner_process_id,owner_generation,heartbeat_at,lease_expires_at,cancellation_requested_at,child_process_id,child_process_started_at,revision,idempotency_key,request_encrypted,result_encrypted";

function job(overrides = {}) {
  return {
    jobId: "job-1", cwd: "root", status: "pending", agent: "builder", mode: "write",
    createdAt, startedAt: "", finishedAt: "", idempotencyKey: "key-1", requestFingerprint: "fp-1",
    requestEncrypted: "request-cipher", ownerInstanceId: "bridge-test", ownerProcessId: 42,
    ownerGeneration: "gen-1", heartbeatAt: createdAt, leaseExpiresAt: "2026-01-01T00:01:00.000Z",
    cancellationRequestedAt: "", childProcessId: 0, childProcessStartedAt: "", revision: 0,
    workerProfileBinding: null, task: "Synthetic admission task", lockMode: "none",
    lockedPaths: [], allowedEdits: [], ...overrides,
  };
}

function createDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
      mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
      owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
      heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
      child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
      idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);`);
  db.close();
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
  return db;
}

function runtime({ dbPath, adapter = null, maxBytes = 2_000_000_000 }) {
  return createQueueStoreRuntime({
    CONFIG: { queueResultMaxChars: 12_000, maxSnapshotFileBytes: 1_000_000, stateDbMaxBytes: maxBytes },
    BRIDGE_INSTANCE_ID: "bridge-test", QUEUE_JOBS: new Map(),
    queueRunStage: () => "queued",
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

function row(dbPath, jobId) {
  const db = open(dbPath);
  try { return db.prepare(`SELECT ${columns} FROM opencode_jobs WHERE job_id = ?`).get(jobId); }
  finally { db.close(); }
}

test("native queue admission matches the JavaScript insert", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jsPath = path.join(root, "js.sqlite");
  const rustPath = path.join(root, "rust.sqlite");
  createDatabase(jsPath); createDatabase(rustPath);
  const js = runtime({ dbPath: jsPath });
  const rust = runtime({ dbPath: rustPath, adapter: native });
  const expected = await js.persistQueueRecord(job());
  const actual = await rust.persistQueueRecord(job());
  assert.deepEqual(actual, expected);
  assert.equal(actual.persisted, true);
  assert.deepEqual(row(rustPath, "job-1"), row(jsPath, "job-1"));
});

test("native admission deduplicates and refuses a changed fingerprint", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  const store = runtime({ dbPath, adapter: native });
  assert.equal((await store.persistQueueRecord(job())).persisted, true);
  const duplicate = await store.persistQueueRecord(job({ jobId: "job-2" }));
  assert.deepEqual(duplicate, { persisted: true, deduplicated: true, jobId: "job-1" });
  const conflict = await store.persistQueueRecord(job({ jobId: "job-3", requestFingerprint: "fp-2" }));
  assert.deepEqual(conflict, { persisted: false, idempotencyConflict: true, jobId: "job-1" });
  assert.equal(row(dbPath, "job-2"), undefined);
  assert.equal(row(dbPath, "job-3"), undefined);
});

test("native admission enforces capacity and falls back on a malformed reply", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const capacityPath = path.join(root, "capacity.sqlite");
  createDatabase(capacityPath);
  const capacity = await runtime({ dbPath: capacityPath, adapter: native, maxBytes: 1 })
    .persistQueueRecord(job());
  assert.equal(capacity.persisted, false);
  assert.equal(capacity.errorType, "state_capacity_exceeded");
  assert.ok(capacity.usedBytes > 0);
  assert.equal(row(capacityPath, "job-1"), undefined);

  const fallbackPath = path.join(root, "fallback.sqlite");
  createDatabase(fallbackPath);
  const malformed = createQueueRequeueNative({ runNativeCore: async () => ({ ok: true, outcome: "inserted" }) });
  const accepted = await runtime({ dbPath: fallbackPath, adapter: malformed }).persistQueueRecord(job());
  assert.equal(accepted.persisted, true);
  assert.equal(row(fallbackPath, "job-1").status, "pending");
});
