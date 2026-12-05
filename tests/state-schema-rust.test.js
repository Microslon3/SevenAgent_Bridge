// Native SQLite state schema creation and additive migrations.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createStateSchemaNative } from "../lib/state-schema-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const native = createStateSchemaNative({ runNativeCore: async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
} });

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test("native state schema refuses to open missing and linked databases", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-schema-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = path.join(root, "missing.sqlite");
  assert.equal((await native.applyStateSchema({ dbPath: missing })).ok, false);
  await assert.rejects(access(missing), { code: "ENOENT" });

  const privateDir = path.join(root, "private");
  await mkdir(privateDir);
  const dbPath = path.join(privateDir, "state.sqlite");
  open(dbPath).close();
  const linkedDir = path.join(root, "linked");
  await symlink(privateDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await native.applyStateSchema({ dbPath: path.join(linkedDir, "state.sqlite") })).ok, false);
  const db = open(dbPath);
  try { assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_master").get().count, 0); }
  finally { db.close(); }
});

test("native state schema creates the complete durable schema once", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await native.applyStateSchema({ dbPath }), { ok: true });
  assert.deepEqual(await native.applyStateSchema({ dbPath }), { ok: true });
  const db = open(dbPath);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
    for (const table of ["locks", "runs", "changed_files", "opencode_jobs", "opencode_pipelines",
      "bridge_instances", "opencode_direct_runs", "queue_job_locks", "opencode_pipeline_children",
      "integration_operations", "integration_operation_files", "consumed_integration_previews",
      "worktree_artifacts", "integration_worktree_cleanup"]) {
      assert.ok(tables.includes(table), `missing ${table}`);
    }
    assert.ok(columns(db, "locks").includes("edits_checkout"));
    assert.ok(columns(db, "opencode_jobs").includes("request_encrypted"));
    assert.ok(columns(db, "opencode_jobs").includes("revision"));
    assert.ok(columns(db, "opencode_pipelines").includes("queue_mode"));
    assert.ok(columns(db, "opencode_direct_runs").includes("result_sealed"));
    assert.ok(columns(db, "integration_operation_files").includes("pre_index_entry_sha256"));
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name);
    for (const index of ["opencode_jobs_idempotency_idx", "opencode_jobs_retry_decision_idx",
      "opencode_pipeline_children_job_idx", "integration_operations_recovery_idx",
      "worktree_artifacts_capacity_idx"]) {
      assert.ok(indexes.includes(index), `missing ${index}`);
    }
  } finally { db.close(); }
});

test("native state schema migrates a legacy single-key locks table", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  const db = open(dbPath);
  try {
    db.exec(`CREATE TABLE locks (normalized_path TEXT PRIMARY KEY, owner_agent TEXT NOT NULL,
      run_id TEXT NOT NULL, token TEXT NOT NULL, lock_mode TEXT NOT NULL, expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL, cwd TEXT, task TEXT);
      INSERT INTO locks VALUES ('src/a.txt', 'builder', 'run-1', 'token', 'write', 10, 5, '/repo', 'edit');`);
  } finally { db.close(); }
  assert.deepEqual(await native.applyStateSchema({ dbPath }), { ok: true });
  const migrated = open(dbPath);
  try {
    const primary = migrated.prepare("PRAGMA table_info(locks)").all()
      .filter((row) => Number(row.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((row) => row.name);
    assert.deepEqual(primary, ["normalized_path", "run_id"]);
    assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM locks").get().count, 1);
    assert.ok(columns(migrated, "locks").includes("edits_checkout"));
  } finally { migrated.close(); }
});

test("malformed state schema replies are ignored", async () => {
  const malformed = createStateSchemaNative({ runNativeCore: async () => ({ ok: "yes" }) });
  assert.equal(await malformed.applyStateSchema({ dbPath: "missing" }), undefined);
});
