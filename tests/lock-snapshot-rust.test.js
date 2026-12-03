import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createLockRuntime } from "../lib/locks.js";
import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const core = createNativeCoreRunner({ rustCore, runCommand, reuseProcess: true });
const legacy = createLockRuntime({});

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "rust-lock-snapshot-"));
  const databases = [];
  t.after(async () => {
    for (const db of databases) db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const create = (name, seed) => {
    const file = path.join(root, name);
    const db = new DatabaseSync(file);
    databases.push(db);
    db.exec(
      "PRAGMA journal_mode = WAL;" +
      "CREATE TABLE locks (normalized_path TEXT,owner_agent TEXT,acquisition_origin TEXT,run_id TEXT," +
      "token TEXT,lock_mode TEXT,expires_at INTEGER,created_at INTEGER,cwd TEXT,task TEXT,edits_checkout INTEGER);" +
      "CREATE TABLE runs (run_id TEXT PRIMARY KEY,status TEXT,finished_at INTEGER);" +
      "CREATE TABLE queue_job_locks (lock_id TEXT);",
    );
    const run = db.prepare("INSERT INTO runs VALUES (?, ?, ?)");
    const association = db.prepare("INSERT INTO queue_job_locks VALUES (?)");
    const lock = db.prepare("INSERT INTO locks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const now = 1000 + seed;
    for (const [index, id] of ["expired", "mixed", "quarantine", "already-complete"].entries()) {
      run.run(id, index === 3 ? "completed" : "running", index === 3 ? now - 10 : null);
      association.run(id);
      const expiry = index === 2 ? Number.MAX_SAFE_INTEGER : now - index;
      lock.run("src/file-" + index, "fixture", index % 2 ? "manual" : null, id, "read",
        "read", expiry, now - index * 3, null, null, index % 2 ? 0 : null);
    }
    lock.run("src/a", "fixture", "internal", "mixed", "local-token", "read", now + 1,
      now - 3, "fixture-cwd", "sha256:" + String(seed).padStart(64, "0"), 1);
    return { file, db, now };
  };
  return { root, create };
}

function state(db) {
  return {
    runs: db.prepare("SELECT * FROM runs ORDER BY run_id").all(),
    associations: db.prepare("SELECT * FROM queue_job_locks ORDER BY lock_id").all(),
    remaining: db.prepare("SELECT run_id, normalized_path FROM locks ORDER BY run_id, normalized_path").all(),
  };
}

test("native snapshots and the JS registry agree on 32 SQLite state transitions", async (t) => {
  const { create } = await fixture(t);
  for (let seed = 0; seed < 32; seed++) {
    const before = create("js-" + seed + ".sqlite", seed);
    const after = create("rust-" + seed + ".sqlite", seed);
    const expected = legacy.listLocksFromDb(before.db, before.now);
    const rows = await core("--lock-snapshot-v1", JSON.stringify({ database: after.file, nowMs: after.now }));
    assert.ok(Array.isArray(rows), "native reply missing for case " + seed);
    assert.ok(rows.every(row => !Object.hasOwn(row, "token")), "lock tokens must stay in SQLite");
    assert.deepEqual(legacy.rowsToLocks(rows), expected, "snapshot case " + seed);
    assert.deepEqual(state(after.db), state(before.db), "database case " + seed);
  }
});

test("production lock listing uses the bootstrapped database and keeps quarantine formatting", async (t) => {
  const { create } = await fixture(t);
  const local = create("runtime.sqlite", 0);
  const calls = [];
  let closes = 0;
  const runtime = createLockRuntime({
    openLockDb: async () => local.db, closeDb: () => { closes++; },
    runNativeCore: async (operation, input) => {
      const result = await core(operation, input);
      calls.push({ operation, path: JSON.parse(input).database, result });
      return result;
    },
  });
  const locks = await runtime.listLocks("fixture-cwd");
  assert.equal(closes, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, "--lock-snapshot-v1");
  assert.equal(path.normalize(calls[0].path), path.normalize(local.file));
  assert.equal(calls[0].result.length, 1);
  assert.equal(locks.length, 1);
  assert.equal(locks[0].id, "quarantine");
  assert.match(runtime.formatAgentLockList(locks), /quarantined \(no expiry\)/);
  assert.deepEqual(state(local.db).associations.map(row => row.lock_id), ["quarantine"]);
});

test("a failed native cleanup rolls back the state transition", async (t) => {
  const { create } = await fixture(t);
  const local = create("broken.sqlite", 2);
  const before = state(local.db);
  local.db.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  assert.equal(await core("--lock-snapshot-v1", JSON.stringify({ database: local.file, nowMs: local.now })), null);
  assert.deepEqual(state(local.db), before);
});

test("an unsupported or unavailable native snapshot uses normal SQLite cleanup", async (t) => {
  const { create } = await fixture(t);
  const local = create("fallback.sqlite", 0);
  const runtime = createLockRuntime({
    openLockDb: async () => local.db, closeDb: () => {},
    runNativeCore: async () => null,
  });
  assert.deepEqual((await runtime.listLocks()).map(lock => lock.id), ["quarantine"]);
  assert.deepEqual(state(local.db).associations.map(row => row.lock_id), ["quarantine"]);
});

test("the native operation never creates a missing database", async (t) => {
  const { root } = await fixture(t);
  const absent = path.join(root, "absent.sqlite");
  assert.equal(await core("--lock-snapshot-v1", JSON.stringify({ database: absent, nowMs: 1 })), null);
  await assert.rejects(stat(absent), { code: "ENOENT" });
});
