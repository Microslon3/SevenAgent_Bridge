// Parity between the JavaScript event-stream inspector and the native state machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createOpenCodeEventRuntime } from "../lib/opencode-events.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const run = (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const nativeCore = async (operation, input) => run(operation, input);
const runtime = createOpenCodeEventRuntime({
  CONFIG: { maxAssistantResponseChars: 10_000 },
  runCommand: () => assert.fail("unexpected command"),
  rustCore: "",
  runNativeCore: nativeCore,
});

const line = value => JSON.stringify(value);
const corpus = [
  {
    name: "final text and tool",
    stdout: [
      line({ type: "tool_use", sessionID: "ses_root", part: { tool: "read", state: { status: "completed", input: { filePath: "src/a.js" }, output: "hello" } } }),
      line({ type: "text", sessionID: "ses_root", part: { type: "text", id: "p1", messageID: "m1", text: "first", time: { end: 1 } } }),
      line({ type: "text", sessionID: "ses_root", part: { type: "text", id: "p1", messageID: "m1", text: "final", time: { end: 1 } } }),
    ].join("\n"),
    stderr: "",
  },
  {
    name: "model evidence and child",
    stdout: [
      line({ type: "message.updated", properties: { info: { role: "assistant", sessionID: "ses_root", providerID: "demo", modelID: "review" } } }),
      line({ type: "step_finish", sessionID: "ses_root", part: { tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 0 } }, cost: 0.001 } }),
      line({ type: "text", sessionID: "ses_child", part: { type: "text", id: "p2", text: "child", time: { end: 1 } } }),
    ].join("\n"),
    stderr: "",
  },
  {
    name: "malformed and permission",
    stdout: [
      "not json",
      line({ type: "tool_use", sessionID: "ses_root", part: { tool: "bash", state: { status: "error", error: "permission denied by policy" } } }),
      line({ type: "error", sessionID: "ses_root", error: { name: "APIError", data: { message: "gateway timeout [504]" } } }),
    ].join("\n"),
    stderr: "permission requested: auto-rejecting\n",
  },
  {
    name: "truncated text and error diagnostics",
    stdout: [
      line({ type: "text", sessionID: "ses_root", part: { type: "text", id: "p", text: "x".repeat(30), time: { end: 1 } } }),
    ].join("\n"),
    stderr: "[504] upstream idle timeout exceeded\n",
  },
];

test("native stream inspection matches the JavaScript inspector", async () => {
  for (const sample of corpus) {
    const expected = runtime.inspectOpenCodeEventStream(sample.stdout, sample.stderr, {});
    const actual = await runtime.inspectOpenCodeEventStreamWithNativeMetrics(sample.stdout, sample.stderr, {});
    assert.deepEqual(actual, expected, sample.name);
  }
});

test("stream with no step events keeps empty usage and no heavy calls", async () => {
  const expected = runtime.inspectOpenCodeEventStream(corpus[0].stdout, "", {});
  const actual = await runtime.inspectOpenCodeEventStreamWithNativeMetrics(corpus[0].stdout, "", {});
  assert.deepEqual(actual.usage, expected.usage);
  assert.deepEqual(actual.heavyToolCalls, expected.heavyToolCalls);
});
