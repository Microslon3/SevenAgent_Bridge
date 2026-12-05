// Native direct-run audit start/finish/prune transactions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createDirectRunAuditNative } from "../lib/direct-run-audit-native.js";
import { createStateSchemaNative } from "../lib/state-schema-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const run = async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const schema = createStateSchemaNative({ runNativeCore: run });
const audit = createDirectRunAuditNative({ runNativeCore: run });
const now = "2026-01-01T00:00:00.000Z";
const cutoff = "2025-01-01T00:00:00.000Z";

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

function startRecord(runId) {
  return { runId, projectKey: "project", kind: "direct", jobId: "", startedAt: now,
    agent: "builder", runnerProfile: "", codexProfile: "", ownerInstanceId: "bridge", ownerProcessId: 42 };
}

function finishRecord(runId) {
  return { runId, status: "completed", errorType: "", finishedAt: "2026-01-01T00:05:00.000Z",
    durationMs: 300000, configuredModel: "opencode/model", modelEvidencePresent: true,
    metrics: { agentRunMs: 1000, outputCount: 2, cost: 0.25 }, resultSealed: "sealed", resultChars: 42 };
}

test("direct-run start, finish and prune transactions persist the row", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-direct-runs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schema.applyStateSchema({ dbPath }), { ok: true });
  const started = await audit.start({ dbPath, record: startRecord("run-1"), maxRows: 10,
    retentionCutoffIso: cutoff, now, orphanRunIds: [] });
  assert.equal(started.ok, true);
  const finished = await audit.finish({ dbPath, record: finishRecord("run-1") });
  assert.equal(finished.ok, true);
  const db = open(dbPath);
  try {
    const row = db.prepare("SELECT status,result_sealed,result_chars,model_evidence_present,cost FROM opencode_direct_runs WHERE run_id='run-1'").get();
    assert.equal(row.status, "completed");
    assert.equal(row.result_sealed, "sealed");
    assert.equal(row.result_chars, 42);
    assert.equal(row.model_evidence_present, 1);
    assert.equal(row.cost, 0.25);
  } finally { db.close(); }
  const missing = await audit.finish({ dbPath, record: finishRecord("missing") });
  assert.equal(missing.errorType, "direct_run_audit_missing");
});

test("direct-run prune abandons orphans, expires old rows and applies the cap", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-direct-runs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schema.applyStateSchema({ dbPath }), { ok: true });
  const db = open(dbPath);
  try {
    db.exec(`INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at)
      VALUES ('orphan', 'project', 'started', '2026-01-01T00:00:00.000Z', 'builder', NULL);
      INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at)
      VALUES ('old', 'project', 'completed', '2020-01-01T00:00:00.000Z', 'builder', '2020-01-01T00:00:00.000Z');`);
  } finally { db.close(); }
  const pruned = await audit.prune({ dbPath, maxRows: 1, retentionCutoffIso: cutoff, now, orphanRunIds: ["orphan"] });
  assert.equal(pruned.abandoned, 1);
  assert.equal(pruned.expired, 1);
  const check = open(dbPath);
  try {
    assert.equal(check.prepare("SELECT status FROM opencode_direct_runs WHERE run_id='orphan'").get().status, "abandoned");
    check.prepare("INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at) VALUES ('live','project','started','2026-01-01T00:00:00.000Z','builder',NULL)").run();
  } finally { check.close(); }
  const full = await audit.start({ dbPath, record: startRecord("new"), maxRows: 1,
    retentionCutoffIso: cutoff, now, orphanRunIds: [] });
  assert.equal(full.errorType, "direct_run_audit_full");
});

test("malformed audit replies are ignored", async () => {
  const malformed = createDirectRunAuditNative({ runNativeCore: async () => ({ ok: "yes" }) });
  assert.equal(await malformed.start({ dbPath: "missing", record: startRecord("r"), maxRows: 1,
    retentionCutoffIso: cutoff, now, orphanRunIds: [] }), undefined);
});
