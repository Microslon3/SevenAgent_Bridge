import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { providerDrainReceiptPath, reclaimDrainedProviderLeases } from "../lib/provider-lease-recovery.js";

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

const windowsGuard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD;
test("the Windows stdio launcher records its empty session after a Bridge crash", {
  skip: process.platform !== "win32" || !windowsGuard ? "Windows guard executable required" : false,
}, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "provider-guard-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const receipts = path.join(root, "provider-drain-receipts");
  mkdirSync(receipts);
  const result = spawnSync(windowsGuard, ["--bridge-stdio", "--", process.execPath,
    "-e", 'console.log(process.env.SEVENAGENT_BRIDGE_DRAIN_ID); process.exit(41);'], {
    env: { ...process.env, CODEX_OPENCODE_STATE_DIR: root }, encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 41, result.stderr);
  assert.match(result.stdout.trim(), /^[a-f0-9]{64}$/);
  assert.ok(existsSync(path.join(receipts, result.stdout.trim() + ".empty")));
});
