// Native worktree artifact registry transactions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createWorktreeRegistryNative } from "../lib/worktree-registry-native.js";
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
const registry = createWorktreeRegistryNative({ runNativeCore: run });
const statuses = ["creating", "retained", "cleanup_failed", "in_use", "cleanup_pending"];

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

test("registry reconcile, reserve, state and list transactions", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schema.applyStateSchema({ dbPath }), { ok: true });
  const now = "2026-01-01T00:00:00.000Z";
  const reconciled = await registry.reconcile({
    dbPath, cwd: "/repo", now,
    discovered: [{ path: "/repo/w/discovered", branch: "discovered", jobId: "discovered", status: "retained", measuredBytes: 12 }],
    present: { "/repo/w/discovered": true },
  });
  assert.equal(reconciled.ok, true);
  assert.equal(await registry.status({ dbPath, worktreePath: "/repo/w/discovered", cwd: "/repo" }), "retained");
  const reserved = await registry.reserve({ dbPath, cwd: "/repo", worktreePath: "/repo/w/reserved",
    branch: "branch", jobId: "job", now, maxCount: 10, maxBytes: 1000, retainedStatuses: statuses });
  assert.equal(reserved.ok, true);
  assert.equal(await registry.markState({ dbPath, worktreePath: "/repo/w/reserved", cwd: "/repo",
    status: "retained", measuredBytes: 42, now }), true);
  const rows = await registry.list({ dbPath, retainedStatuses: statuses });
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.worktreePath === "/repo/w/reserved").measuredBytes, 42);
  assert.equal(await registry.deleteCreating({ dbPath, worktreePath: "/repo/w/reserved", cwd: "/repo" }), true);
  const db = open(dbPath);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_artifacts WHERE worktree_path='/repo/w/reserved'").get().count, 1);
  } finally { db.close(); }
});

test("registry reconciliation marks a vanished active row cleaned and capacity is bounded", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schema.applyStateSchema({ dbPath }), { ok: true });
  const now = "2026-01-01T00:00:00.000Z";
  const db = open(dbPath);
  try {
    db.prepare(`INSERT INTO worktree_artifacts VALUES ('/repo/w/gone', '/repo', 'gone', 'job', 'retained', 10, ?, ?, NULL)`)
      .run(now, now);
  } finally { db.close(); }
  const reconciled = await registry.reconcile({
    dbPath, cwd: "/repo", now, discovered: [], present: { "/repo/w/gone": false },
  });
  assert.equal(reconciled.markedMissing, 1);
  assert.equal(await registry.status({ dbPath, worktreePath: "/repo/w/gone", cwd: "/repo" }), "cleaned");
  const capacity = await registry.reserve({ dbPath, cwd: "/repo", worktreePath: "/repo/w/new",
    branch: "b", jobId: "j", now, maxCount: 0, maxBytes: 1000, retainedStatuses: statuses });
  assert.equal(capacity.ok, false);
  assert.equal(capacity.errorType, "worktree_capacity_exceeded");
});

test("registry recovers stale claims and releases only the matching owner", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  open(dbPath).close();
  assert.deepEqual(await schema.applyStateSchema({ dbPath }), { ok: true });
  const now = "2026-01-01T00:00:00.000Z";
  const db = open(dbPath);
  try {
    db.prepare(`INSERT INTO worktree_artifacts VALUES ('/repo/w/dead', '/repo', 'dead', 'dead-job', 'in_use', 0, ?, ?, NULL)`).run(now, now);
    db.prepare(`INSERT INTO worktree_artifacts VALUES ('/repo/w/alive', '/repo', 'alive', 'alive-job', 'in_use', 0, ?, ?, NULL)`).run(now, now);
  } finally { db.close(); }
  const recovered = await registry.recoverClaims({ dbPath, now, aliveJobIds: ["alive-job"] });
  assert.deepEqual(recovered, ["/repo/w/dead"]);
  assert.equal(await registry.status({ dbPath, worktreePath: "/repo/w/dead", cwd: "/repo" }), "retained");
  assert.equal(await registry.status({ dbPath, worktreePath: "/repo/w/alive", cwd: "/repo" }), "in_use");
  assert.equal(await registry.releaseClaim({ dbPath, worktreePath: "/repo/w/alive", cwd: "/repo", jobId: "alive-job", now }), true);
  assert.equal(await registry.status({ dbPath, worktreePath: "/repo/w/alive", cwd: "/repo" }), "retained");
});

test("malformed registry replies are ignored", async () => {
  const malformed = createWorktreeRegistryNative({ runNativeCore: async () => ({ ok: "yes" }) });
  assert.equal(await malformed.status({ dbPath: "missing", worktreePath: "p", cwd: "c" }), undefined);
  assert.equal(await malformed.list({ dbPath: "missing", retainedStatuses: statuses }), undefined);
});
