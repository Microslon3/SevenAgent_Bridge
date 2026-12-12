import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { confirmedQueueOwnerExit, providerDrainReceiptPath, pruneQueueDrainReceipts, reclaimDrainedProviderLeases } from "../lib/provider-lease-recovery.js";
import { createProviderLeaseRuntime } from "../lib/provider-leases.js";
import { createStateSchema } from "../lib/state/schema.js";

const PROVIDER_DB_FILE = "provider-concurrency.sqlite";

function writeLegacyProviderLeaseDb(dbPath, schemaVersion) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE provider_leases (
        lease_id TEXT PRIMARY KEY, provider_key TEXT NOT NULL, owner_instance_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
    `);
    if (schemaVersion !== undefined) db.exec(`PRAGMA schema_version = ${schemaVersion}`);
  } finally {
    db.close();
  }
}

function closeTrackedHandles(handles) {
  while (handles.length > 0) {
    try {
      handles.pop().close();
    } catch {
      // Already closed by the test.
    }
  }
}

async function openTracked(runtime, handles) {
  const db = await runtime.openProviderLeaseDb({ deadlineAt: Date.now() + 5000 });
  handles.push(db);
  return db;
}

function createLeaseTestRuntime(root, counters) {
  const schema = createStateSchema();
  return createProviderLeaseRuntime({
    assertNoLinkedPath: async () => {},
    closeDb: db => db.close(),
    delayWithSignal: ms => new Promise(resolve => setTimeout(resolve, ms)),
    effectiveBridgeStateDirectory: () => root,
    ensureTableColumn(db, table, column, definition) {
      counters.ensureTableColumn += 1;
      if (counters.ensureTableColumn === counters.failAt) throw new Error("interrupted migration");
      schema.ensureTableColumn(db, table, column, definition);
    },
  });
}

test("a confirmed empty job releases only its dead Bridge owner's ordinary lease", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-recovery-"));
  const dbPath = path.join(root, "provider-concurrency.sqlite");
  const ownerPid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim());
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec(`
    CREATE TABLE provider_leases (
      lease_id TEXT PRIMARY KEY, owner_instance_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, drain_session_id TEXT NOT NULL
    )
  `);
  const insert = db.prepare("INSERT INTO provider_leases VALUES (?, ?, ?, ?, ?)");
  const expiry = Date.now() + 240_000;
  const ids = { drained: "a".repeat(64), live: "b".repeat(64), quarantined: "c".repeat(64) };
  insert.run("drained", "crashed", ownerPid, expiry, ids.drained);
  insert.run("drained-2", "crashed", ownerPid, expiry, ids.drained);
  insert.run("unconfirmed", "crashed", ownerPid, expiry, "d".repeat(64));
  insert.run("quarantined", "crashed", ownerPid, Number.MAX_SAFE_INTEGER, ids.quarantined);
  insert.run("live", "live", process.pid, expiry, ids.live);

  for (const id of ["drained", "live", "quarantined"]) {
    const receipt = providerDrainReceiptPath(dbPath, ids[id]);
    mkdirSync(path.dirname(receipt), { recursive: true });
    writeFileSync(receipt, "");
  }

  assert.equal(reclaimDrainedProviderLeases(db, dbPath), 2);
  assert.equal(reclaimDrainedProviderLeases(db, dbPath), 0);
  assert.deepEqual(db.prepare("SELECT lease_id FROM provider_leases ORDER BY lease_id").all().map(row => row.lease_id),
    ["live", "quarantined", "unconfirmed"]);
});

test("queue proof matches the exited PID and launcher session, and survives provider cleanup", t => {
  const root = mkdtempSync(path.join(tmpdir(), "queue-drain-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dbPath = path.join(root, "provider-concurrency.sqlite");
  const pid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim());
  const session = "a".repeat(64);
  const providerProof = providerDrainReceiptPath(dbPath, session);
  const dir = path.dirname(providerProof);
  const queueProof = path.join(dir, `queue-${pid}-${session}.empty`);
  const owner = `${pid}-1234-${session}`;
  mkdirSync(dir);
  writeFileSync(providerProof, "");
  assert.equal(confirmedQueueOwnerExit(root, owner, pid), false);
  writeFileSync(queueProof, "incomplete");
  assert.equal(confirmedQueueOwnerExit(root, owner, pid), false);
  writeFileSync(queueProof, "");
  writeFileSync(path.join(dir, `queue-${process.pid}-${session}.empty`), "");
  assert.equal(confirmedQueueOwnerExit(root, owner, pid), true);
  assert.equal(confirmedQueueOwnerExit(root, owner, process.pid), false);
  assert.equal(confirmedQueueOwnerExit(root, `${process.pid}-1234-${session}`, process.pid), false);
  assert.equal(confirmedQueueOwnerExit(root, `${pid}-1234-${"b".repeat(64)}`, pid), false);

  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE provider_leases (lease_id, owner_instance_id, owner_pid, expires_at, drain_session_id)");
    reclaimDrainedProviderLeases(db, dbPath);
  } finally { db.close(); }
  assert.equal(existsSync(providerProof), false);
  pruneQueueDrainReceipts(dir);
  assert.equal(confirmedQueueOwnerExit(root, owner, pid), true);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(queueProof, old, old);
  pruneQueueDrainReceipts(dir);
  assert.equal(existsSync(queueProof), false);
});

const windowsGuard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD;
test("the Windows stdio launcher records its empty session after a Bridge crash", {
  skip: process.platform !== "win32" || !windowsGuard ? "Windows guard executable required" : false,
}, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-guard-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const receipts = path.join(root, "provider-drain-receipts");
  mkdirSync(receipts);
  const result = spawnSync(windowsGuard, ["--bridge-stdio", "--", process.execPath,
    "-e", 'console.log(process.pid, process.env.SEVENAGENT_BRIDGE_DRAIN_ID); process.exit(41);'], {
    env: { ...process.env, CODEX_OPENCODE_STATE_DIR: root }, encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 41, result.stderr);
  const [pid, session] = result.stdout.trim().split(" ");
  assert.match(session, /^[a-f0-9]{64}$/);
  assert.ok(existsSync(path.join(receipts, session + ".empty")));
  assert.equal(confirmedQueueOwnerExit(root, `${pid}-1234-${session}`, Number(pid)), true);
});

test("provider lease schema initialization is cached for the same verified database file", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-init-cache-"));
  const handles = [];
  const counters = { ensureTableColumn: 0 };
  const runtime = createLeaseTestRuntime(root, counters);
  t.after(() => {
    closeTrackedHandles(handles);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const first = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 3);
  assert.deepEqual(
    first.prepare("SELECT name FROM pragma_table_info('provider_leases') ORDER BY name").all().map(row => row.name),
    ["containment", "created_at", "drain_session_id", "expires_at", "heartbeat_at", "lease_id", "owner_instance_id", "owner_pid", "provider_key"]
  );
  const tables = first.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  for (const table of ["provider_capacities", "provider_cooldowns", "provider_pause_strikes", "runtime_settings"]) {
    assert.ok(tables.includes(table), `expected ${table} to exist`);
  }

  const second = await openTracked(runtime, handles);
  assert.notEqual(second, first);
  assert.equal(counters.ensureTableColumn, 3, "a repeat open must not rerun DDL or column checks");
  assert.equal(second.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(second.prepare("PRAGMA synchronous").get().synchronous, 2);
  const busyTimeout = second.prepare("PRAGMA busy_timeout").get().timeout;
  assert.ok(busyTimeout > 0 && busyTimeout <= 5000);
  assert.equal(second.prepare("SELECT COUNT(*) AS count FROM provider_capacities").get().count, 0);

  first.close();
  handles.splice(handles.indexOf(first), 1);
  assert.equal(second.prepare("SELECT COUNT(*) AS count FROM provider_cooldowns").get().count, 0);
});

test("a replaced provider database is reinitialized and external schema changes are detected", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-init-replace-"));
  const dbPath = path.join(root, PROVIDER_DB_FILE);
  const handles = [];
  const counters = { ensureTableColumn: 0 };
  const runtime = createLeaseTestRuntime(root, counters);
  t.after(() => {
    closeTrackedHandles(handles);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  writeLegacyProviderLeaseDb(dbPath);
  const legacy = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 3);
  assert.deepEqual(
    legacy.prepare("SELECT name FROM pragma_table_info('provider_leases') WHERE name IN ('heartbeat_at', 'containment', 'drain_session_id') ORDER BY name").all().map(row => row.name),
    ["containment", "drain_session_id", "heartbeat_at"]
  );
  await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 3);

  const schemaVersion = legacy.prepare("PRAGMA schema_version").get().schema_version;
  closeTrackedHandles(handles);
  const replacementPath = path.join(root, "replacement.sqlite");
  writeLegacyProviderLeaseDb(replacementPath, schemaVersion);
  rmSync(dbPath, { force: true, maxRetries: 3 });
  rmSync(`${dbPath}-wal`, { force: true, maxRetries: 3 });
  rmSync(`${dbPath}-shm`, { force: true, maxRetries: 3 });
  renameSync(replacementPath, dbPath);

  const replaced = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 6, "a replacement file must be initialized again");
  assert.deepEqual(
    replaced.prepare("SELECT name FROM pragma_table_info('provider_leases') WHERE name IN ('heartbeat_at', 'containment', 'drain_session_id') ORDER BY name").all().map(row => row.name),
    ["containment", "drain_session_id", "heartbeat_at"]
  );
  await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 6);

  closeTrackedHandles(handles);
  const external = new DatabaseSync(dbPath);
  try {
    external.exec("DROP TABLE provider_cooldowns;");
  } finally {
    external.close();
  }
  const reopened = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 9, "an external schema change must be detected");
  assert.ok(
    reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_cooldowns'").get(),
    "the dropped table must be recreated"
  );
});

test("deleting the provider database clears cached initialization before recreation", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-init-delete-"));
  const dbPath = path.join(root, PROVIDER_DB_FILE);
  const handles = [];
  const counters = { ensureTableColumn: 0 };
  const runtime = createLeaseTestRuntime(root, counters);
  t.after(() => {
    closeTrackedHandles(handles);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  await openTracked(runtime, handles);
  await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 3, "the warm cache must skip reinitialization");

  closeTrackedHandles(handles);
  rmSync(dbPath, { force: true, maxRetries: 3 });
  rmSync(`${dbPath}-wal`, { force: true, maxRetries: 3 });
  rmSync(`${dbPath}-shm`, { force: true, maxRetries: 3 });

  const recreated = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 6, "a recreated database must run schema initialization again");
  assert.ok(
    recreated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_cooldowns'").get(),
    "the recreated database must have its full schema"
  );
});

test("simultaneous provider lease opens initialize a fresh database safely", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-init-concurrent-"));
  const handles = [];
  const counters = { ensureTableColumn: 0 };
  const runtime = createLeaseTestRuntime(root, counters);
  t.after(() => {
    closeTrackedHandles(handles);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const [first, second] = await Promise.all([
    openTracked(runtime, handles),
    openTracked(runtime, handles),
  ]);
  assert.notEqual(first, second);
  const initializedChecks = counters.ensureTableColumn;
  assert.equal(initializedChecks, 3);
  first.prepare("INSERT INTO provider_capacities (provider_key, capacity, updated_at) VALUES (?, ?, ?)").run("provider-a", 2, Date.now());
  assert.equal(second.prepare("SELECT capacity FROM provider_capacities WHERE provider_key = ?").get("provider-a").capacity, 2);
  const third = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, initializedChecks);
  assert.equal(third.prepare("SELECT COUNT(*) AS count FROM provider_pause_strikes").get().count, 0);
});

test("a failed provider migration rolls back and the next open retries it", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-slot-init-retry-"));
  const handles = [];
  t.after(() => {
    closeTrackedHandles(handles);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const dbPath = path.join(root, PROVIDER_DB_FILE);
  writeLegacyProviderLeaseDb(dbPath);
  const counters = { ensureTableColumn: 0, failAt: 2 };
  const runtime = createLeaseTestRuntime(root, counters);
  await assert.rejects(openTracked(runtime, handles), /interrupted migration/);
  const probe = new DatabaseSync(dbPath);
  try {
    assert.equal(probe.prepare("SELECT name FROM pragma_table_info('provider_leases') WHERE name = 'heartbeat_at'").get(), undefined);
    assert.equal(probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_cooldowns'").get(), undefined);
  } finally {
    probe.close();
  }
  const retry = await openTracked(runtime, handles);
  assert.equal(counters.ensureTableColumn, 5);
  assert.deepEqual(retry.prepare("SELECT heartbeat_at, containment, drain_session_id FROM provider_leases").all(), []);
});
