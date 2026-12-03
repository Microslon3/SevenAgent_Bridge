import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { lockFixture } from "./helpers/lock-fixture.js";

const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core"
    + (process.platform === "win32" ? ".exe" : ""), import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const core = createNativeCoreRunner({ rustCore, runCommand, reuseProcess: true });
const digest = value => "sha256:" + createHash("sha256").update(value).digest("hex");

function fixture(t, options = {}) {
  const events = [];
  const runNativeCore = async (operation, input) => {
    const reply = await core(operation, input);
    if (operation === "--lock-mutation-v1") {
      const request = JSON.parse(input);
      events.push({ request, reply });
      if (options.dropReply?.(request, reply)) return null;
    }
    return reply;
  };
  const f = lockFixture(options.legacy ? {} : { runNativeCore });
  t.after(() => f.close());
  return { ...f, events };
}

test("Node and Rust agree on path conflicts, token checks and partial release", async t => {
  async function scenario(f) {
    const first = await f.acquire({ paths: ["src/a", "src/b"], lockType: "write" });
    assert.ok(first.ok, first.error);
    assert.ok(f.rows().every(row => row.token === digest(first.lock.token)));
    const same = await f.acquire({ paths: ["src/a/nested"], lockType: "read" });
    assert.equal(same.conflict?.lockId, first.lock.id);
    assert.deepEqual(same.conflict.overlap, ["src/a/nested", "src/a"]);
    assert.equal((await f.release(first.lock, { token: "wrong" })).released, false);
    assert.equal((await f.release(first.lock, { paths: ["src/a"] })).released, true);
    assert.deepEqual(f.rows().map(row => row.normalized_path), ["src/b"]);
    assert.equal(f.db.prepare("SELECT status FROM runs WHERE run_id = ?").get(first.lock.id).status, "running");
    const again = await f.acquire({ paths: ["src/a/nested"], lockType: "read" });
    assert.ok(again.ok);
    assert.equal((await f.release(first.lock)).released, true);
    assert.equal((await f.release(again.lock)).released, true);
    return f.db.prepare("SELECT status, lock_mode FROM runs ORDER BY lock_mode").all();
  }
  const js = await scenario(fixture(t, { legacy: true }));
  const rust = fixture(t);
  assert.deepEqual(await scenario(rust), js);
  assert.deepEqual(rust.events.map(event => event.reply?.kind), [
    "supported", "acquired", "conflict", "unmatched", "released", "acquired", "released", "released",
  ]);
  assert.ok(rust.events.every(({ reply }) => !reply?.rows?.some(row => Object.hasOwn(row, "token"))));
});

test("Rust serializes competing owners and enforces the integration journal and queue fence", async t => {
  const f = fixture(t);
  f.db.prepare("INSERT INTO integration_operations VALUES ('op', ?, 'quarantined', 'today')").run(f.root);
  const blocked = await f.acquire({ paths: ["src/a"], origin: "manual" });
  assert.equal(blocked.operationId, "op");
  assert.equal(f.events.at(-1).reply?.kind, "integration_blocked");
  f.db.exec("UPDATE integration_operations SET status = 'committed'");
  f.db.exec("INSERT INTO opencode_jobs VALUES ('job', 'owner', 'generation', 'running', NULL)");
  const queueOwner = { jobId:"job", ownerInstanceId:"owner", ownerGeneration:"generation" };
  const lost = await f.acquire({ paths: ["src/a"], queueOwner: { ...queueOwner, ownerGeneration:"old" } });
  assert.equal(lost.errorType, "queue_ownership_lost");
  assert.equal(f.rows().length, 0);
  const race = await Promise.all([
    f.acquire({ paths: ["src/a"], queueOwner }),
    f.acquire({ paths: ["src/a"], queueOwner }),
  ]);
  assert.equal(race.filter(result => result.ok).length, 1);
  assert.equal(race.filter(result => result.conflict).length, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM queue_job_locks").get().count, 1);
  const winner = race.find(result => result.ok);
  assert.equal((await f.release(winner.lock)).released, true);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM queue_job_locks").get().count, 0);
  assert.deepEqual(f.events.slice(-3).map(event => event.reply?.kind).sort(), ["acquired","conflict","released"]);
});

test("native heartbeat renews complete leases and preserves quarantine and partial ownership", async t => {
  const f = fixture(t);
  const lease = await f.acquire({ paths:["src/a", "src/b"], ttlMs:30_000 });
  assert.ok(lease.ok);
  const heartbeat = f.runtime().startHardLockHeartbeat(lease.lock, 90_000);
  t.after(() => heartbeat());
  assert.equal(await heartbeat.pulse(), true);
  assert.equal(f.events.at(-1).reply?.kind, "renewed");
  assert.ok(f.rows().every(row => row.expires_at === lease.lock.expiresAt));
  const other = await f.acquire({ paths:["src/q"], ttlMs:30_000 });
  const held = f.runtime().startHardLockHeartbeat(other.lock, 60_000);
  t.after(() => held());
  f.db.prepare("UPDATE locks SET expires_at = ? WHERE run_id = ?").run(Number.MAX_SAFE_INTEGER, other.lock.id);
  assert.equal(await held.pulse(), true);
  assert.equal(f.events.at(-1).reply?.kind, "quarantined");
  assert.equal(f.rows().find(row => row.run_id === other.lock.id).expires_at, Number.MAX_SAFE_INTEGER);
  f.db.prepare("DELETE FROM locks WHERE run_id = ? AND normalized_path = 'src/a'").run(lease.lock.id);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await heartbeat.pulse(), false);
  assert.equal(f.events.at(-1).reply?.kind, "lost");
  assert.equal(heartbeat.assertOwned()?.errorType, "write_lock_ownership_lost");
  assert.equal(f.rows().find(row => row.run_id === lease.lock.id).expires_at, lease.lock.expiresAt);
});

test("lost acquisition replies recover the committed token or fence a late writer", async t => {
  const recovered = fixture(t, { dropReply: (_, reply) => reply?.kind === "acquired" });
  const lock = await recovered.acquire({ paths:["src/recovered"] });
  assert.ok(lock.ok);
  assert.equal(recovered.rows()[0].token, digest(lock.lock.token));
  assert.equal((await recovered.release(lock.lock)).released, true);

  const base = fixture(t);
  base.db.exec("CREATE TRIGGER reject_locks BEFORE INSERT ON locks BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
  const refused = await base.acquire({ paths:["src/refused"] });
  assert.equal(refused.errorType, "lock_database_failed");
  const receive = base.events.at(-1);
  assert.equal(receive.reply, null);
  base.db.exec("DROP TRIGGER reject_locks");
  const late = await core("--lock-mutation-v1", JSON.stringify(receive.request));
  assert.equal(late, null);
  assert.equal(base.rows().length, 0);
});

test("legacy path normalization still governs locks when native comparison cannot represent the row", async t => {
  const f = fixture(t);
  const old = await f.acquire({ paths:["src/file"] });
  f.db.prepare("UPDATE locks SET normalized_path = ? WHERE run_id = ?").run("src//file", old.lock.id);
  const conflict = await f.acquire({ paths:["src/file"] });
  assert.equal(f.events.at(-1).reply?.kind, "compatibility");
  assert.equal(conflict.conflict?.lockId, old.lock.id);
});
