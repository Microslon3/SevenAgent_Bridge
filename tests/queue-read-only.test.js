import "./test-env.js";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startQueueBenchmarkWriter } from "../bin/benchmarks/sqlite-contention.js";
import { createStateCrypto } from "../lib/state/crypto.js";

process.argv.push("--self-test");
process.env.CODEX_OPENCODE_QUEUE_MODE = "sqlite";
const { __selfTest: { internals: I, hooks } } = await import("../server.js");

async function fixture(t) {
  const scratch = await mkdtemp(path.join(await realpath(tmpdir()), "queue-read-"));
  const cwd = path.join(scratch, "repo");
  await mkdir(cwd);
  const previous = hooks.stateDirectoryOverride;
  hooks.stateDirectoryOverride = path.join(scratch, "state");
  t.after(async () => {
    hooks.stateDirectoryOverride = previous;
    await rm(scratch, { recursive: true, force: true });
  });
  return { scratch, cwd, dbPath: I.stateDbPath(cwd) };
}

function readInstance(db) {
  return db.prepare("SELECT * FROM bridge_instances WHERE instance_id = ?").get(I.BRIDGE_INSTANCE_ID);
}

function dataVersion(db) {
  return db.prepare("PRAGMA data_version").get().data_version;
}

test("queue detail, history, ownership and recovery inspection read committed data without registering", async t => {
  const { cwd, dbPath } = await fixture(t);
  await I.withProjectRootCache(async () => {
    const seed = await I.openLockDb(cwd);
    try {
      const { encryptIntegrationJournalBytes } = createStateCrypto(I);
      const encrypted = await encryptIntegrationJournalBytes(Buffer.from('{"resultText":"private fixture"}'), "queue-result\0job");
      const now = new Date().toISOString();
      const future = new Date(Date.now() + 120_000).toISOString();
      seed.prepare(`INSERT INTO opencode_jobs
        (job_id, cwd, status, agent, mode, created_at, record_json, result_encrypted,
         owner_instance_id, owner_generation, lease_expires_at, revision)
        VALUES ('job', ?, 'running', 'fixture', 'read', ?, ?, ?, ?, 'gen', ?, 1)`
      ).run(cwd, now, JSON.stringify({ jobId: "job", cwd }), encrypted, I.BRIDGE_INSTANCE_ID, future);
    } finally { seed.close(); }

    const observer = new DatabaseSync(dbPath);
    try {
      const row = readInstance(observer);
      const version = dataVersion(observer);
      const recovery = I.server._registeredTools.inspect_opencode_queue_recovery.handler;
      const record = { jobId: "job", cwd, ownerGeneration: "gen" };
      const writer = await startQueueBenchmarkWriter(dbPath, 1500);
      try {
        const detail = await I.readPersistedQueueRecord("job", cwd);
        assert.equal(detail.resultText, "private fixture");
        assert.equal(detail.cancellationRequested, false);
        assert.equal(detail.revision, 1);
        assert.deepEqual((await I.queryPersistedQueueRecords(cwd, "", { limit: 1 })).records.map(row => row.jobId), ["job"]);
        assert.equal(writer.locked(), true, "ordinary reads should complete while the writer still holds the lock");
        assert.equal((await I.assertQueueRecordDurableOwnership(record)).ok, true);
        assert.match((await recovery({ cwd }, {})).content[0].text, /Nonterminal records: 1/);
        assert.equal(writer.locked(), true, "ownership and inspection should also complete before the lock is released");
        assert.equal(dataVersion(observer), version);
        assert.deepEqual(readInstance(observer), row);
      } finally { await writer.close(); }

      observer.prepare(`UPDATE opencode_jobs SET owner_generation = 'new-gen',
        cancellation_requested_at = '2026-01-01T00:00:00.000Z', revision = 2 WHERE job_id = 'job'`).run();
      const changed = await I.readPersistedQueueRecord("job", cwd);
      assert.equal(changed.cancellationRequested, true);
      assert.equal(changed.revision, 2);
      assert.equal((await I.assertQueueRecordDurableOwnership(record)).ok, false);
      assert.match((await recovery({ cwd }, {})).content[0].text, /new-gen/);
      assert.equal(dataVersion(observer), version);
      assert.deepEqual(readInstance(observer), row);
      await delay(15);
      assert.match((await recovery({ cwd, reconcileExpired: true }, {})).content[0].text, /confirmed expired reconciliation/);
      assert.ok(dataVersion(observer) > version);
      assert.notEqual(readInstance(observer).heartbeat_at, row.heartbeat_at);
      observer.prepare("UPDATE bridge_instances SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE instance_id = ?")
        .run(I.BRIDGE_INSTANCE_ID);
      assert.equal((await I.assertQueueRecordDurableOwnership({ ...record, ownerGeneration: "new-gen" })).ok, false);
    } finally { observer.close(); }
  });
});

test("cold, replaced and relocated state is initialized for a read without registering", async t => {
  const { scratch, cwd, dbPath } = await fixture(t);
  await I.withProjectRootCache(async () => {
    async function checkRead() {
      assert.equal((await I.queryPersistedQueueRecords(cwd)).total, 0);
      const db = new DatabaseSync(I.stateDbPath(cwd), { readOnly: true });
      try { assert.equal(readInstance(db), undefined); }
      finally { db.close(); }
    }

    await checkRead();
    await rename(dbPath, dbPath + ".old");
    // An older schema at the original path must not inherit the cached readiness.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT, mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT)");
    legacy.close();
    await checkRead();
    await rm(dbPath);
    await mkdir(dbPath);
    await assert.rejects(I.queryPersistedQueueRecords(cwd), /regular file/);

    const realDir = path.join(scratch, "target");
    await mkdir(realDir);
    const relocated = path.join(scratch, "relocated");
    hooks.stateDirectoryOverride = relocated;
    await symlink(realDir, relocated, "junction");
    await assert.rejects(I.queryPersistedQueueRecords(cwd), /link|junction/);
    hooks.stateDirectoryOverride = path.join(scratch, "different");
    await checkRead();
  });
});
