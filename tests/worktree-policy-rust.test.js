// Native worktree cleanup and retention decisions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createWorktreePolicyNative } from "../lib/worktree-policy-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const native = createWorktreePolicyNative({ runNativeCore: async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
} });
const oid = "a".repeat(40);

test("cleanup and branch decisions match the worktree contract", async () => {
  assert.deepEqual(await native.cleanupDecision({ cleanupMode: "never", hasPath: true, success: true,
    branch: "b", expectedBranchOid: "", actualBranchOid: "" }), { action: "skip", reason: "configured never" });
  assert.deepEqual(await native.cleanupDecision({ cleanupMode: "on_success", hasPath: true, success: false,
    branch: "b", expectedBranchOid: "", actualBranchOid: "" }), { action: "skip", reason: "job did not finish successfully" });
  assert.deepEqual(await native.cleanupDecision({ cleanupMode: "always", hasPath: true, success: true,
    branch: "b", expectedBranchOid: oid, actualBranchOid: "b".repeat(40) }),
  { action: "retain", reason: "source_branch_identity_changed",
    error: "The source branch changed after its last content check; the worktree was retained." });
  assert.deepEqual(await native.cleanupDecision({ cleanupMode: "on_success", hasPath: true, success: true,
    branch: "b", expectedBranchOid: oid, actualBranchOid: oid }),
  { action: "remove", force: true, branchRef: "refs/heads/b", expectedBranchOid: oid });
  assert.equal((await native.branchCleanupDecision({ branch: "HEAD", expectedBranchOid: oid, branchRefExists: true })).action, "skip");
  assert.equal((await native.branchCleanupDecision({ branch: "b", expectedBranchOid: oid, branchRefExists: true })).action, "delete");
  assert.equal((await native.branchCleanupDecision({ branch: "b", expectedBranchOid: "", branchRefExists: false })).action, "already_absent");
  assert.equal((await native.branchCleanupDecision({ branch: "b", expectedBranchOid: "", branchRefExists: true })).action, "partial");
});

test("empty retry and sweep decisions cover the retention edges", async () => {
  const base = { mode: "write", worktreePath: "/tmp/wt", changedFiles: 0, exists: true, baseCommit: oid,
    statusExitCode: 0, statusStdout: "", headExitCode: 0, headStdout: oid };
  assert.equal((await native.emptyRetryDecision(base)).remove, true);
  assert.equal((await native.emptyRetryDecision({ ...base, mode: "read" })).remove, false);
  assert.equal((await native.emptyRetryDecision({ ...base, changedFiles: 1 })).remove, false);
  assert.equal((await native.emptyRetryDecision({ ...base, statusStdout: " M a" })).remove, false);
  assert.equal((await native.emptyRetryDecision({ ...base, headStdout: "b".repeat(40) })).remove, false);
  const sweep = { worktreePath: "/tmp/wt", missing: false, durableCleanup: false, cleanupLabel: "",
    alreadySwept: false, hasCwd: true, projectRoot: "present" };
  assert.equal((await native.sweepDecision(sweep)).action, "cleanup");
  assert.equal((await native.sweepDecision({ ...sweep, missing: true })).action, "finish");
  assert.equal((await native.sweepDecision({ ...sweep, durableCleanup: true })).action, "finish");
  assert.equal((await native.sweepDecision({ ...sweep, cleanupLabel: "retained_for_review" })).action, "finish");
  assert.equal((await native.sweepDecision({ ...sweep, alreadySwept: true })).action, "skip");
  assert.equal((await native.sweepDecision({ ...sweep, hasCwd: false })).action, "skip");
});

test("malformed worktree policy replies are ignored", async () => {
  const malformed = createWorktreePolicyNative({ runNativeCore: async () => ({ action: 1 }) });
  assert.equal(await malformed.cleanupDecision({ cleanupMode: "never", hasPath: false, success: false,
    branch: "", expectedBranchOid: "", actualBranchOid: "" }), undefined);
  assert.equal(await malformed.emptyRetryDecision({ mode: "write", worktreePath: "p", changedFiles: 0,
    exists: true, baseCommit: "", statusExitCode: 0, statusStdout: "", headExitCode: 0, headStdout: "" }), undefined);
});
