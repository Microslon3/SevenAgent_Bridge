// Native retention/pruning transaction.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createStatePruneNative } from "../lib/state-prune-native.js";
import { createStateSchemaNative } from "../lib/state-schema-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const run = async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const schemaNative = createStateSchemaNative({ runNativeCore: run });
const pruneNative = createStatePruneNative({ runNativeCore: run });

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

function request(dbPath, overrides = {}) {
  return { dbPath, nowMs: 10_000, queueCutoff: "2020-01-01T00:00:00.000Z",
    auditCutoff: 5_000, auditCutoffIso: "2020-01-01T00:00:00.000Z",
    terminalPipelineMaxRows: 100, terminalJobMaxRows: 100, terminalIntegrationMaxRows: 100,
    ...overrides };
}

test("native pruning expires locks and removes old retained rows", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schemaNative.applyStateSchema({ dbPath }), { ok: true });
  const db = open(dbPath);
  try {
    db.exec(`INSERT INTO locks (normalized_path, owner_agent, acquisition_origin, run_id, token, lock_mode, expires_at, created_at)
      VALUES ('p', 'builder', 'legacy', 'run-old', 'token', 'write', 1, 1);
      INSERT INTO queue_job_locks VALUES ('run-old', 'job-old', 'gen');
      INSERT INTO runs (run_id, agent, status, started_at, finished_at) VALUES ('run-old', 'builder', 'running', 1, NULL);
      INSERT INTO runs (run_id, agent, status, started_at, finished_at) VALUES ('run-released', 'builder', 'released', 1, 1000);
      INSERT INTO changed_files VALUES ('run-old', 'p', 1), ('run-released', 'p', 1);
      INSERT INTO consumed_integration_previews VALUES ('preview', 1, 1);
      INSERT INTO opencode_pipelines (pipeline_id, cwd, status, created_at, updated_at, record_json, revision)
        VALUES ('pipe-old', 'root', 'completed', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}', 1);
      INSERT INTO opencode_pipelines (pipeline_id, cwd, status, created_at, updated_at, record_json, revision)
        VALUES ('pipe-active', 'root', 'running', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}', 1);
      INSERT INTO opencode_jobs (job_id, cwd, status, agent, mode, created_at, finished_at, record_json, updated_at)
        VALUES ('job-old', 'root', 'completed', 'builder', 'read', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}', '2000-01-01T00:00:00.000Z');
      INSERT INTO opencode_jobs (job_id, cwd, status, agent, mode, created_at, finished_at, record_json, updated_at)
        VALUES ('job-child', 'root', 'completed', 'builder', 'read', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}', '2000-01-01T00:00:00.000Z');
      INSERT INTO opencode_jobs (job_id, cwd, status, agent, mode, created_at, record_json, owner_generation, child_process_id)
        VALUES ('job-running', 'root', 'running', 'builder', 'write', '2000-01-01T00:00:00.000Z', '{}', 'gen', 1234);
      INSERT INTO locks (normalized_path, owner_agent, acquisition_origin, run_id, token, lock_mode, expires_at, created_at)
        VALUES ('protected', 'builder', 'internal', 'run-protected', 'token', 'write', 1, 1),
          ('other', 'builder', 'internal', 'run-other-generation', 'token', 'write', 1, 1);
      INSERT INTO queue_job_locks VALUES ('run-protected', 'job-running', 'gen'),
        ('run-other-generation', 'job-running', 'previous-gen');
      INSERT INTO opencode_pipeline_children VALUES ('pipe-active', 0, 'job-child', '2000-01-01T00:00:00.000Z');
      INSERT INTO integration_operations (operation_id, cwd, pipeline_id, owner_instance_id, owner_generation, status, target_head, target_state_sha256, pre_index_sha256, patch_sha256, source_base_commit, source_state_sha256, contract_sha256, affected_paths_json, created_at, updated_at, finished_at)
        VALUES ('op-old', 'root', '', 'bridge', 'gen', 'committed', '', '', '', '', '', '', '', '[]', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
      INSERT INTO integration_operation_files (operation_id, ordinal, path, pre_kind, pre_sha256, post_sha256, post_encrypted)
        VALUES ('op-old', 0, 'p', 'file', '', '', '');
      INSERT INTO worktree_artifacts VALUES ('wt', 'root', 'branch', 'job', 'cleaned', 0, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');`);
  } finally { db.close(); }
  const outcome = await pruneNative.pruneState(request(dbPath));
  assert.equal(outcome.ok, true);
  const check = open(dbPath);
  try {
    assert.deepEqual(check.prepare("SELECT run_id FROM locks").all().map(row => row.run_id), ["run-protected"]);
    assert.equal(check.prepare("SELECT status FROM runs WHERE run_id='run-old'").get().status, "expired");
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM runs WHERE run_id='run-released'").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM changed_files").get().count, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM opencode_jobs WHERE job_id='job-old'").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM opencode_jobs WHERE job_id='job-child'").get().count, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM opencode_pipelines WHERE pipeline_id='pipe-old'").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM opencode_pipelines WHERE pipeline_id='pipe-active'").get().count, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM integration_operations").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM integration_operation_files").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM consumed_integration_previews").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM worktree_artifacts").get().count, 0);
    assert.deepEqual(check.prepare("SELECT lock_id FROM queue_job_locks").all().map(row => row.lock_id), ["run-protected"]);
  } finally { check.close(); }
});

test("native pruning applies terminal row caps and malformed replies are ignored", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schemaNative.applyStateSchema({ dbPath }), { ok: true });
  const db = open(dbPath);
  try {
    for (const [id, time] of [["a", "2000-01-01T00:00:00.000Z"], ["b", "2001-01-01T00:00:00.000Z"], ["c", "2002-01-01T00:00:00.000Z"]]) {
      db.prepare(`INSERT INTO opencode_pipelines (pipeline_id, cwd, status, created_at, updated_at, record_json, revision)
        VALUES (?, 'root', 'completed', ?, ?, '{}', 1)`).run(id, time, time);
    }
  } finally { db.close(); }
  const outcome = await pruneNative.pruneState(request(dbPath, {
    queueCutoff: "1999-01-01T00:00:00.000Z", terminalPipelineMaxRows: 2,
  }));
  assert.equal(outcome.ok, true);
  const check = open(dbPath);
  try {
    assert.deepEqual(check.prepare("SELECT pipeline_id FROM opencode_pipelines ORDER BY pipeline_id").all().map(row => row.pipeline_id), ["b", "c"]);
  } finally { check.close(); }
  const malformed = createStatePruneNative({ runNativeCore: async () => ({ ok: "yes" }) });
  assert.equal(await malformed.pruneState(request(dbPath)), undefined);
});
