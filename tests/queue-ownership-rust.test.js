import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createQueueClaimRuntime } from "../lib/queue/claim.js";
import { queueLeaseFixture } from "./helpers/queue-lease-fixture.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const binary = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const core = createNativeCoreRunner({ rustCore: binary, runCommand, reuseProcess: true });
const operation = "--queue-ownership-v1";
const expiry = () => new Date(Date.now() + 60_000).toISOString();

function fixture(runNativeCore) {
  const f = queueLeaseFixture({ file: true, leaseMs: 60_000, runNativeCore });
  f.db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    ALTER TABLE opencode_jobs ADD COLUMN started_at TEXT DEFAULT '';
    ALTER TABLE opencode_jobs ADD COLUMN finished_at TEXT DEFAULT '';
    ALTER TABLE opencode_jobs ADD COLUMN owner_process_id INTEGER DEFAULT 0;
    ALTER TABLE opencode_jobs ADD COLUMN child_process_id INTEGER DEFAULT 0;
    ALTER TABLE opencode_jobs ADD COLUMN child_process_started_at TEXT DEFAULT '';
    CREATE TABLE opencode_pipeline_children (job_id TEXT, pipeline_id TEXT);
    CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, status TEXT, batch_state TEXT);
  `);
  const claim = createQueueClaimRuntime({
    BRIDGE_INSTANCE_ID: "local", CONFIG: { queueLeaseMs: 60_000 },
    closeDb() {}, effectiveQueueMode: () => "sqlite", openLockDb: async () => f.db,
    queueRecordDurableSummary: record => ({ status: record.status, revision: record.revision }),
    runNativeCore,
  });
  return { ...f, claim };
}

function seedClaim(f, seed) {
  const status = ["pending", "planned", "blocked"][seed % 3];
  const kind = Math.floor(seed / 3);
  const local = f.local({ status, leaseExpiresAt: expiry() });
  f.insert({
    status: kind === 10 ? "held" : status,
    owner_instance_id: kind === 5 ? "foreign" : "local",
    owner_generation: kind === 6 ? "foreign" : "gen",
    revision: kind === 7 ? 8 : 7,
    cancellation_requested_at: kind === 8 ? new Date().toISOString() : "",
    lease_expires_at: kind === 9 ? new Date(Date.now() - 10_000).toISOString() : expiry(),
  });
  f.instance(kind === 4 ? new Date(Date.now() - 10_000).toISOString() : expiry());
  if ([1, 2, 3].includes(kind)) {
    f.db.exec("INSERT INTO opencode_pipeline_children VALUES ('job','pipeline')");
    f.db.prepare("INSERT INTO opencode_pipelines VALUES ('pipeline',?,?)")
      .run(kind === 2 ? "failed" : "running", kind === 3 ? "prepared" : "released");
  }
  return local;
}

function view(f, record) {
  const row = f.read();
  const summary = JSON.parse(row.record_json);
  return {
    status: row.status, revision: row.revision, cancellation: Boolean(row.cancellation_requested_at),
    jobSummary: [summary.status, summary.revision, summary.sentinel],
    record: [record.status, record.revision, Boolean(record.cancellationRequested), record.errorType],
  };
}

test("queue claim matches Node in 33 job, lease and parent lifecycle cases", async () => {
  for (let seed = 0; seed < 33; seed++) {
    const calls = [];
    const throughRust = fixture(async (flag, input) => {
      const result = await core(flag, input);
      calls.push({ flag, result });
      return result;
    });
    const legacy = fixture();
    try {
      const a = seedClaim(legacy, seed);
      const b = seedClaim(throughRust, seed);
      assert.deepEqual(await throughRust.claim(b), await legacy.claim(a), String(seed));
      assert.deepEqual(view(throughRust, b), view(legacy, a), String(seed));
      assert.equal(calls.length, 1, String(seed));
      assert.equal(calls[0].flag, operation);
      assert.ok(calls[0].result?.status);
    } finally { throughRust.close(); legacy.close(); }
  }
});

test("watchdog renewal reuses the SQLite acknowledgement after a lost response", async () => {
  let reply;
  const f = fixture(async (flag, input) => {
    reply = await core(flag, input);
    return null;
  });
  try {
    f.insert({ lease_expires_at: expiry() });
    f.instance(expiry());
    const record = f.local({ leaseExpiresAt: expiry(), providerWaitInfo: { waiting: true, phase: "fixture" } });
    const renewed = await f.runtime.renewQueueRecordDurableOwnership(record);
    assert.equal(reply?.status, "renewed");
    assert.equal(renewed.ok, true);
    assert.equal(record.revision, 8);
    assert.equal(f.read().revision, 8);
    assert.equal(JSON.parse(f.read().record_json).providerWaitInfo.phase, "fixture");
  } finally { f.close(); }
});

test("a delayed native claim cannot start a job after Node refused it", async () => {
  let delayed;
  const f = fixture(async (flag, input) => {
    delayed = { flag, input };
    return null;
  });
  try {
    const record = seedClaim(f, 9);
    assert.deepEqual(await f.claim(record), { ok: false, status: "pending" });
    f.db.exec("UPDATE opencode_pipelines SET batch_state = 'released'");
    const reply = await core(delayed.flag, delayed.input);
    assert.equal(reply?.status, "unavailable");
    assert.equal(f.read().status, "pending");
  } finally { f.close(); }
});

test("two simultaneous claims publish exactly one running job and one revision", async () => {
  const f = fixture(core);
  try {
    const first = seedClaim(f, 0);
    const second = f.local({ status: "pending", leaseExpiresAt: expiry() });
    const results = await Promise.all([f.claim(first), f.claim(second)]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(f.read().revision, 8);
    assert.equal(f.read().status, "running");
  } finally { f.close(); }
});

test("cancellation after a native commit reaches the worker's pre-execution cancellation path", async () => {
  let local;
  const f = fixture(async (flag, input) => {
    const reply = await core(flag, input);
    assert.equal(reply?.status, "claimed");
    local.db.prepare("UPDATE opencode_jobs SET cancellation_requested_at = ?, revision = revision + 1")
      .run(new Date().toISOString());
    return reply;
  });
  local = f;
  try {
    const record = seedClaim(f, 0);
    assert.deepEqual(await f.claim(record), { ok: true });
    assert.equal(record.cancellationRequested, true);
    assert.equal(record.status, "running");
    assert.equal(record.revision, 9);
    assert.equal(f.read().revision, 9);
  } finally { f.close(); }
});

test("a watchdog renewal with a cancelled or foreign row does not advance its revision", async () => {
  for (const change of [{ cancellation_requested_at: new Date().toISOString() }, { owner_generation: "other" }]) {
    const f = fixture(core);
    try {
      f.insert({ lease_expires_at: expiry(), ...change });
      f.instance(expiry());
      const current = f.local({ leaseExpiresAt: expiry() });
      assert.deepEqual(await f.runtime.renewQueueRecordDurableOwnership(current), { ok: false });
      assert.equal(f.read().revision, 7);
    } finally { f.close(); }
  }
});
