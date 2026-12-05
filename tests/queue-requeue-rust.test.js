// Parity between the JavaScript terminal requeue transactions and Rust SQLite CAS writes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createQueueRequeueNative } from "../lib/queue-requeue-native.js";
import { retryFixture } from "./helpers/queue-retry-fixture.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const native = createQueueRequeueNative({ runNativeCore: async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
} });

const selected = value => ({
  requeuedAs: value.requeuedAs || "",
  retryDecisionOutcome: value.retryDecisionOutcome || "",
  attemptHistory: value.attemptHistory || [],
});

test("mark-requeued CAS writes agree with JavaScript", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-requeue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const js = retryFixture({ dbFile: path.join(root, "js.sqlite") });
  const rust = retryFixture({ dbFile: path.join(root, "rust.sqlite") });
  try {
    const first = await js.runtime.markQueueJobRequeued("root", "old", "next");
    const nativeFirst = await native.markQueueJobRequeued({ dbPath: rust.dbPath, jobId: "old", newJobId: "next" });
    assert.deepEqual(selected(js.read()), selected(rust.read()));
    assert.equal(first.marked, true);
    assert.equal(nativeFirst.marked, true);
    const second = await js.runtime.markQueueJobRequeued("root", "old", "other");
    const nativeSecond = await native.markQueueJobRequeued({ dbPath: rust.dbPath, jobId: "old", newJobId: "other" });
    assert.equal(second.marked, false);
    assert.equal(nativeSecond.marked, false);
    assert.equal(selected(js.read()).requeuedAs, selected(rust.read()).requeuedAs);
  } finally { js.close(); rust.close(); }
});

test("terminal summary patches and reads agree with JavaScript", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-requeue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const js = retryFixture({ dbFile: path.join(root, "js.sqlite") });
  const rust = retryFixture({ dbFile: path.join(root, "rust.sqlite") });
  try {
    const fields = { retryDecisionOutcome: "gave_up", attemptHistory: ["old demo/review agent_timeout"] };
    const expected = await js.runtime.patchTerminalQueueSummary("root", "old", fields, {
      onlyIf: (current, terminal) => ["failed", "interrupted"].includes(terminal.status)
        && !current.parentJobId && !current.cancellationRequested && !current.cancellationRequestedAt
        && !current.requeuedAs && current.completionOutcome !== "gave_up" && !current.retryDecisionOutcome,
    });
    const actual = await native.patchTerminalQueueSummary({
      dbPath: rust.dbPath, jobId: "old", fields, predicate: "retrySettle",
    });
    assert.equal(actual.patched, true);
    assert.equal(expected.patched, true);
    assert.deepEqual(selected(js.read()), selected(rust.read()));
    const jsRead = await js.runtime.patchTerminalQueueSummary("root", "old", {}, { onlyIf: () => false });
    const nativeRead = await native.patchTerminalQueueSummary({ dbPath: rust.dbPath, jobId: "old", predicate: "never" });
    assert.equal(jsRead.summary.retryDecisionOutcome, "gave_up");
    assert.deepEqual(selected(nativeRead.summary), selected(jsRead.summary));
    const refused = await native.patchTerminalQueueSummary({
      dbPath: rust.dbPath, jobId: "old", fields: { x: 1 }, predicate: "retrySettle",
    });
    assert.equal(refused.patched, false);
    assert.equal(refused.reason, "condition");
    assert.equal(refused.summary.retryDecisionOutcome, "gave_up");
  } finally { js.close(); rust.close(); }
});

test("unreadable terminal rows fail closed without writes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-requeue-bad-json-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const js = retryFixture({ dbFile: path.join(root, "js.sqlite") });
  const rust = retryFixture({ dbFile: path.join(root, "rust.sqlite") });
  try {
    for (const fixture of [js, rust]) {
      fixture.db.exec("UPDATE opencode_jobs SET record_json = '{bad' WHERE job_id = 'old'");
    }
    const jsMark = await js.runtime.markQueueJobRequeued("root", "old", "next");
    const nativeMark = await native.markQueueJobRequeued({ dbPath: rust.dbPath, jobId: "old", newJobId: "next" });
    assert.equal(jsMark.marked, false);
    assert.equal(nativeMark.marked, false);
    assert.equal(nativeMark.reason, jsMark.reason);
    const jsPatch = await js.runtime.patchTerminalQueueSummary("root", "old", { x: 1 }, { onlyIf: () => true });
    const nativePatch = await native.patchTerminalQueueSummary({ dbPath: rust.dbPath, jobId: "old", fields: { x: 1 }, predicate: "retrySettle" });
    assert.equal(jsPatch.patched, false);
    assert.equal(nativePatch.patched, false);
    assert.equal(nativePatch.reason, jsPatch.reason);
  } finally { js.close(); rust.close(); }
});

test("native adapter falls back when the core is unavailable", async () => {
  const missing = createQueueRequeueNative({ runNativeCore: async () => null });
  assert.equal(await missing.markQueueJobRequeued({ dbPath: "missing", jobId: "a", newJobId: "b" }), undefined);
  const malformed = createQueueRequeueNative({ runNativeCore: async () => ({ ok: true }) });
  assert.equal(await malformed.markQueueJobRequeued({ dbPath: "missing", jobId: "a", newJobId: "b" }), undefined);
  assert.equal(await malformed.patchTerminalQueueSummary({ dbPath: "missing", jobId: "a", predicate: "never" }), undefined);
  assert.equal(await malformed.readTerminal({ dbPath: "missing", jobId: "a" }), undefined);
});

test("retry runtime routes terminal writes through native and sanitizes fields", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-requeue-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "state.sqlite");
  let calls = 0;
  const adapter = createQueueRequeueNative({ runNativeCore: async (operation, input) => {
    calls += 1;
    const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } });
  const fixture = retryFixture({ dbFile: dbPath, queueRequeueNative: adapter, nativeStateDbPath: () => dbPath });
  try {
    const patched = await fixture.runtime.patchTerminalQueueSummary("root", "old", {
      token: "must-not-be-persisted", retryDecisionOutcome: "gave_up", attemptHistory: ["a"],
    }, { predicate: "retrySettle", onlyIf: (current, terminal) => terminal.status === "failed" && !current.requeuedAs });
    assert.equal(patched.patched, true);
    assert.equal(calls, 1);
    assert.equal(fixture.read().retryDecisionOutcome, "gave_up");
    assert.equal("token" in fixture.read(), false);
    const marked = await fixture.runtime.markQueueJobRequeued("root", "old", "next");
    assert.equal(marked.marked, true);
    assert.equal(calls, 2);
    assert.equal(fixture.read().requeuedAs, "next");
  } finally { fixture.close(); }
});
