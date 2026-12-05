// Native atomic pipeline activation: rows, release CAS, capacity and conflicts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createQueueRequeueNative } from "../lib/queue-requeue-native.js";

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

function createDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
      mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
      owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
      heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
      child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
      idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);
    CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, process_id INTEGER, started_at TEXT,
      heartbeat_at TEXT, lease_expires_at TEXT);
    CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER,
      request_encrypted TEXT, details_encrypted TEXT, owner_instance_id TEXT, owner_generation TEXT,
      owner_heartbeat_at TEXT, owner_lease_expires_at TEXT, expected_child_count INTEGER,
      batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
    CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT,
      created_at TEXT, PRIMARY KEY (pipeline_id, ordinal), UNIQUE (job_id));
    INSERT INTO bridge_instances VALUES ('bridge-test', 42, '${createdAt}', '${createdAt}', '${lease}');
    INSERT INTO opencode_pipelines VALUES ('pipe-1', 'root', 'planned', '${createdAt}', '${createdAt}',
      '{"status":"planned","revision":3}', 3, 'pipeline-request', NULL,
      'bridge-test', 'gen-1', '${createdAt}', '${lease}', 0, 'unstarted', 'none', 'sqlite');`);
  db.close();
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
  return db;
}

function child(index, overrides = {}) {
  return {
    jobId: `child-${index}`, cwd: "root", agent: "builder", mode: "write", createdAt,
    ownerInstanceId: "bridge-test", ownerProcessId: 42, ownerGeneration: "gen-1",
    idempotencyKey: `child-key-${index}`, requestEncrypted: `request-${index}`,
    resultEncrypted: `result-${index}`,
    heldRecordJson: JSON.stringify({ jobId: `child-${index}`, status: "held", revision: 0 }),
    pendingRecordJson: JSON.stringify({ jobId: `child-${index}`, status: "pending", revision: 1 }),
    ...overrides,
  };
}

function request(dbPath, children, overrides = {}) {
  return {
    dbPath, bridgeInstanceId: "bridge-test", pipelineId: "pipe-1", expectedRevision: 3,
    ownerGeneration: "gen-1", maxBytes: 2_000_000_000, incomingBytes: 100,
    commitAt: "2026-01-01T00:00:05.000Z", commitLeaseExpiresAt: lease,
    candidate: { recordJson: '{"status":"running","revision":4}', detailsEncrypted: "pipeline-details",
      revision: 4, expectedChildCount: children.length, cleanupState: "none" },
    children, ...overrides,
  };
}

test("native pipeline activation inserts and releases all children atomically", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-pipeline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  const children = [child(1), child(2)];
  const outcome = await native.activatePipelineBatch(request(dbPath, children));
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.queueJobIds, ["child-1", "child-2"]);

  const db = open(dbPath);
  try {
    const jobs = db.prepare("SELECT job_id,status,revision,record_json,idempotency_key,request_encrypted,result_encrypted FROM opencode_jobs ORDER BY job_id").all();
    assert.deepEqual(jobs.map(job => [job.job_id, job.status, job.revision, job.idempotency_key, job.request_encrypted, job.result_encrypted]), [
      ["child-1", "pending", 1, "child-key-1", "request-1", "result-1"],
      ["child-2", "pending", 1, "child-key-2", "request-2", "result-2"],
    ]);
    assert.match(jobs[0].record_json, /"status":"pending"/);
    assert.deepEqual(db.prepare("SELECT pipeline_id,ordinal,job_id FROM opencode_pipeline_children ORDER BY ordinal").all().map(row => [row.ordinal, row.job_id]), [[0, "child-1"], [1, "child-2"]]);
    const pipeline = db.prepare("SELECT status,revision,details_encrypted,expected_child_count,batch_state,queue_mode FROM opencode_pipelines WHERE pipeline_id='pipe-1'").get();
    assert.equal(pipeline.status, "running");
    assert.equal(pipeline.revision, 4);
    assert.equal(pipeline.details_encrypted, "pipeline-details");
    assert.equal(pipeline.expected_child_count, 2);
    assert.equal(pipeline.batch_state, "released");
    assert.equal(pipeline.queue_mode, "sqlite");
  } finally { db.close(); }

  // Replay the original activation as if the first response was lost.
  const again = await native.activatePipelineBatch(request(dbPath, children, { maxBytes: 1 }));
  assert.deepEqual(again, outcome);
  const unrelated = await native.activatePipelineBatch(request(dbPath, children.toReversed()));
  assert.deepEqual(unrelated, { ok: false, errorType: "pipeline_concurrent_update",
    error: "Pipeline activation ownership or revision changed before the atomic batch transaction." });
});

test("native pipeline activation refuses capacity and idempotency conflicts", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-pipeline-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const capacityPath = path.join(root, "capacity.sqlite");
  createDatabase(capacityPath);
  const capacity = await native.activatePipelineBatch(request(capacityPath, [child(1)], { maxBytes: 1 }));
  assert.equal(capacity.ok, false);
  assert.equal(capacity.errorType, "state_capacity_exceeded");
  assert.ok(capacity.usedBytes > 0);

  const conflictPath = path.join(root, "conflict.sqlite");
  createDatabase(conflictPath);
  const db = open(conflictPath);
  try {
    db.prepare(`INSERT INTO opencode_jobs VALUES ('existing', 'root', 'pending', 'builder', 'write',
      ?, '', '', '{}', 'bridge-test', 42, 'gen-1', ?, ?, ?, '', 0, '', 0, 'child-key-1', 'old-request', NULL)`)
      .run(createdAt, createdAt, createdAt, lease);
  } finally { db.close(); }
  const conflict = await native.activatePipelineBatch(request(conflictPath, [child(1)]));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorType, "pipeline_batch_idempotency_conflict");
});

test("malformed pipeline activation replies are ignored", async () => {
  const malformed = createQueueRequeueNative({ runNativeCore: async () => ({ ok: true }) });
  assert.equal(await malformed.activatePipelineBatch(request("missing", [child(1)])), undefined);
});
