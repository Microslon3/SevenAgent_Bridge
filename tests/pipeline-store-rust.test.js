// Native pipeline claim and snapshot transactions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createPipelineStoreNative } from "../lib/pipeline-store-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const native = createPipelineStoreNative({ runNativeCore: async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
} });

const at = "2026-01-01T00:00:00.000Z";
const lease = "2999-01-01T00:00:00.000Z";

function createDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
    CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER, request_encrypted TEXT,
      details_encrypted TEXT, owner_instance_id TEXT, owner_generation TEXT, owner_heartbeat_at TEXT,
      owner_lease_expires_at TEXT, expected_child_count INTEGER, batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
    INSERT INTO bridge_instances VALUES ('bridge-test', '${lease}');
    INSERT INTO opencode_pipelines VALUES ('pipe-1', 'root', 'planned', '${at}', '${at}',
      '{"pipelineId":"pipe-1","status":"planned","revision":2}', 2, 'request', NULL,
      '', '', '', '', 0, 'unstarted', 'none', 'sqlite');`);
  db.close();
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
  return db;
}

function snapshot(overrides = {}) {
  return {
    pipelineId: "pipe-1", cwd: "root", status: "planned", createdAt: at,
    updatedAt: "2026-01-01T00:00:05.000Z", recordJson: '{"pipelineId":"pipe-1","status":"planned","revision":1}',
    revision: 1, requestEncrypted: "request", detailsEncrypted: "details",
    ownerInstanceId: "bridge-test", ownerGeneration: "gen", ownerHeartbeatAt: at,
    ownerLeaseExpiresAt: lease, expectedChildCount: 0, batchState: "unstarted",
    cleanupState: "none", queueMode: "sqlite", ...overrides,
  };
}

test("native pipeline claim renews, claims and refuses a duplicate", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-pipeline-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  const prepared = await native.preparePipelineClaim({ dbPath, pipelineId: "pipe-1" });
  assert.equal(prepared.outcome, "ready");
  assert.equal(prepared.current.revision, 2);
  assert.equal(prepared.ownerLeaseExpiresAt, null);

  const candidate = {
    updatedAt: "2026-01-01T00:00:05.000Z",
    recordJson: '{"pipelineId":"pipe-1","status":"planned","revision":3}',
    revision: 3, ownerInstanceId: "bridge-test", ownerGeneration: "new-gen",
    ownerHeartbeatAt: "2026-01-01T00:00:05.000Z", ownerLeaseExpiresAt: lease, queueMode: "sqlite",
  };
  const claimed = await native.commitPipelineClaim({
    dbPath, pipelineId: "pipe-1", mode: "claim", expectedRevision: 2,
    ownerInstanceId: "", ownerGeneration: "", candidate,
  });
  assert.equal(claimed.outcome, "claimed");
  const db = open(dbPath);
  try {
    const row = db.prepare("SELECT status,revision,owner_instance_id,owner_generation,record_json FROM opencode_pipelines WHERE pipeline_id='pipe-1'").get();
    assert.equal(row.status, "planned");
    assert.equal(row.revision, 3);
    assert.equal(row.owner_instance_id, "bridge-test");
    assert.equal(row.owner_generation, "new-gen");
    assert.match(row.record_json, /"revision":3/);
  } finally { db.close(); }

  const renewed = await native.commitPipelineClaim({
    dbPath, pipelineId: "pipe-1", mode: "renew", expectedRevision: 3,
    ownerInstanceId: "bridge-test", ownerGeneration: "new-gen",
    renewedAt: "2026-01-01T00:00:06.000Z", renewedLeaseExpiresAt: lease,
  });
  assert.equal(renewed.outcome, "renewed");
  const duplicate = await native.commitPipelineClaim({
    dbPath, pipelineId: "pipe-1", mode: "claim", expectedRevision: 2,
    ownerInstanceId: "", ownerGeneration: "", candidate,
  });
  assert.equal(duplicate.outcome, "concurrent");
});

test("native pipeline claim refuses a heartbeat after preparation", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-pipeline-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  const db = open(dbPath);
  try {
    db.prepare("UPDATE opencode_pipelines SET owner_instance_id = 'bridge-test', owner_generation = 'old-gen', owner_lease_expires_at = ?").run(at);
    db.prepare("UPDATE bridge_instances SET lease_expires_at = ?").run(at);
    for (const renew of [
      () => db.prepare("UPDATE opencode_pipelines SET owner_lease_expires_at = ?").run(lease),
      () => db.prepare("UPDATE bridge_instances SET lease_expires_at = ?").run(lease),
    ]) {
      const prepared = await native.preparePipelineClaim({ dbPath, pipelineId: "pipe-1" });
      renew();
      const outcome = await native.commitPipelineClaim({
        dbPath, pipelineId: "pipe-1", mode: "claim", expectedRevision: 2,
        ownerInstanceId: "bridge-test", ownerGeneration: "old-gen", expectedPipelineLease: prepared.current.owner_lease_expires_at,
        expectedInstanceLease: prepared.ownerLeaseExpiresAt, candidate: snapshot({ revision: 3 }),
      });
      assert.equal(outcome.outcome, "concurrent");
      assert.equal(db.prepare("SELECT owner_generation FROM opencode_pipelines").get().owner_generation, "old-gen");
      db.prepare("UPDATE opencode_pipelines SET owner_lease_expires_at = ?").run(at);
    }
  } finally { db.close(); }
});

test("native pipeline snapshots create, update and report conflicts", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-pipeline-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  createDatabase(dbPath);
  const createdSnapshot = snapshot({ pipelineId: "pipe-3" });
  const created = await native.writePipelineSnapshot({ dbPath, create: true, maxBytes: 2_000_000_000, snapshot: createdSnapshot });
  assert.equal(created.outcome, "created");
  const duplicate = await native.writePipelineSnapshot({ dbPath, create: true, maxBytes: 2_000_000_000, snapshot: createdSnapshot });
  assert.equal(duplicate.outcome, "concurrent");
  const next = { ...createdSnapshot, status: "running", revision: 2,
    recordJson: '{"pipelineId":"pipe-3","status":"running","revision":2}' };
  const updated = await native.writePipelineSnapshot({ dbPath, create: false, expectedRevision: 1, maxBytes: 2_000_000_000, snapshot: next });
  assert.equal(updated.outcome, "updated");
  const conflict = await native.writePipelineSnapshot({ dbPath, create: false, expectedRevision: 1, maxBytes: 2_000_000_000, snapshot: next });
  assert.equal(conflict.outcome, "concurrent");
  assert.equal(conflict.current.revision, 2);
  const capacity = await native.writePipelineSnapshot({ dbPath, create: true, maxBytes: 1, snapshot: snapshot({ pipelineId: "pipe-2" }) });
  assert.equal(capacity.ok, false);
  assert.equal(capacity.errorType, "state_capacity_exceeded");
});

test("malformed pipeline store replies are ignored", async () => {
  const malformed = createPipelineStoreNative({ runNativeCore: async () => ({ ok: true }) });
  assert.equal(await malformed.preparePipelineClaim({ dbPath: "missing", pipelineId: "pipe" }), undefined);
  assert.equal(await malformed.writePipelineSnapshot({ dbPath: "missing", create: true, snapshot: snapshot() }), undefined);
});
