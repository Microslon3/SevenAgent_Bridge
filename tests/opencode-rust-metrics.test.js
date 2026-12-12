import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

import { createOpenCodeEventRuntime } from "../lib/opencode-events.js";
import { createEventParseMemo } from "../lib/opencode-run.js";
import { createCommandRuntime } from "../lib/run-command.js";

const platformSuffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + platformSuffix, import.meta.url));
const CONFIG = { maxAssistantResponseChars: 50_000 };
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const js = createOpenCodeEventRuntime({ CONFIG, rustCore: "" });

function step(session, input, output = 0) {
  return { type: "step_finish", sessionID: session, part: { tokens: { input, output } } };
}

function tool(session, name, output) {
  return {
    type: "tool_use", sessionID: session,
    part: { tool: name, state: { output, input: { filePath: "src/" + name } } },
  };
}

const start = { type: "step_start", sessionID: "root" };
const final = {
  type: "text", sessionID: "root",
  part: { type: "text", text: "Result.", time: { end: 100 }, messageID: "msg", id: "part" },
};
const stream = (...events) => events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n");

test("the native helper matches event metrics and MCP-facing fields across 32 deterministic streams", async () => {
  let nativeCalls = 0;
  let receivedNativeMetrics = 0;
  const native = createOpenCodeEventRuntime({
    CONFIG, rustCore,
    runCommand: async (...args) => {
      nativeCalls++;
      assert.equal(args[0], rustCore);
      if (args[1][0] === "--opencode-stream-v1") return runCommand(...args);
      assert.deepEqual(args[1], ["--opencode-metrics-v1"]);
      const result = await runCommand(...args);
      if (result.exitCode === 0 && JSON.parse(result.stdout).usage?.steps > 0) receivedNativeMetrics++;
      return result;
    },
  });
  const fixtures = [];
  for (let seed = 0; seed < 32; seed++) {
    const child = "subagent";
    const count = (index) => ((seed + 1) * (index + 3) * 313 % 299) / 10;
    fixtures.push(stream(
      seed % 2 ? step(child, count(0)) : start,
      tool(child, "child-read", "xyz"),
      tool("root", "zero-a", ""), tool("root", "zero-b", ""),
      seed % 3 === 0 ? ["noise", "{broken"][seed % 2] : { type: "unknown" },
      ...Array.from({ length: seed }, (_, index) =>
        tool("root", "read-" + index, index % 2 ? "🏠" : "a")),
      step("root", count(1), count(2)),
      step(child, count(3), seed % 2 ? "3.25" : true),
      {
        type: "step_finish", part: {
          sessionID: "root", cost: count(4) / 1000,
          tokens: { input: count(5) + 35, cache: { read: count(6), write: count(7) }, reasoning: seed },
        },
      },
      step(child, count(8) + 75),
      tool("root", "unused-final-tool", "left out"),
      final,
      step("root", count(9) + 120),
    ));
  }
  for (const [seed, stdout] of fixtures.entries()) {
    assert.deepEqual(await native.inspectOpenCodeEventStreamWithNativeMetrics(stdout),
      js.inspectOpenCodeEventStream(stdout), "fixture " + seed);
  }
  // One stream inspection and one usage aggregation per fixture.
  assert.equal(nativeCalls, fixtures.length * 2);
  assert.equal(receivedNativeMetrics, fixtures.length);
});

test("the result uses the native reply and preserves the existing event payload", async () => {
  const stdout = stream(start, step("root", 1), final);
  const legacy = js.inspectOpenCodeEventStream(stdout);
  const usage = { ...legacy.usage, inputCount: 123 };
  const runtime = createOpenCodeEventRuntime({
    CONFIG, rustCore,
    runCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ usage, heavyToolCalls: [] }) }),
  });
  assert.deepEqual(await runtime.inspectOpenCodeEventStreamWithNativeMetrics(stdout), { ...legacy, usage });
});

test("absent or invalid binaries and invalid measurements retain compatibility behavior", async () => {
  const stdout = stream(start, step("root", 1), step("root", 2), final);
  const expected = js.inspectOpenCodeEventStream(stdout);
  for (const result of [{ exitCode: 125 }, { exitCode: 0, stdout: "{broken" },
    { exitCode: 0, stdout: JSON.stringify({ usage: {}, heavyToolCalls: [] }) }]) {
    const runtime = createOpenCodeEventRuntime({ CONFIG, rustCore, runCommand: async () => result });
    assert.deepEqual(await runtime.inspectOpenCodeEventStreamWithNativeMetrics(stdout), expected);
  }

  const runtime = createOpenCodeEventRuntime({ CONFIG, rustCore, runCommand });
  const overflow = stream(start, step("root", 1e308), step("root", 1e308), final);
  assert.deepEqual(await runtime.inspectOpenCodeEventStreamWithNativeMetrics(overflow),
    js.inspectOpenCodeEventStream(overflow));
  const malformedCount = stream(start, step("root", { toString: 3 }), final);
  assert.deepEqual(await runtime.inspectOpenCodeEventStreamWithNativeMetrics(malformedCount),
    js.inspectOpenCodeEventStream(malformedCount));

  const missing = createOpenCodeEventRuntime({ CONFIG, rustCore: rustCore + ".missing" + platformSuffix, runCommand });
  assert.deepEqual(await missing.inspectOpenCodeEventStreamWithNativeMetrics(stdout), expected);
  const disabled = createOpenCodeEventRuntime({ CONFIG, rustCore: "relative.exe", runCommand: () => assert.fail() });
  assert.deepEqual(await disabled.inspectOpenCodeEventStreamWithNativeMetrics(stdout), expected);
});

test("the event parse memo reuses exact lines, isolates attempts and bounds its cache", () => {
  const line = JSON.stringify(step("root", 5));
  const reader = createEventParseMemo();
  const parsed = reader()(line);
  assert.equal(reader()(line), parsed);
  assert.notEqual(reader()(" " + line), parsed);
  assert.notEqual(createEventParseMemo()()(line), parsed);

  const failures = [];
  for (let index = 0; index < 2; index++) {
    try {
      reader()("{broken");
    } catch (error) {
      failures.push(error);
    }
  }
  assert.equal(failures.length, 2);
  assert.notEqual(failures[0], failures[1]);
  assert.equal(reader()(line), parsed);

  const entries = createEventParseMemo();
  const first = entries();
  const replay = entries();
  for (let index = 0; index < 512; index++) assert.equal(first(line), replay(line));
  assert.notEqual(first(line), replay(line));

  const sized = createEventParseMemo();
  const large = JSON.stringify({ pad: "x".repeat(400_000) });
  const live = sized();
  const finish = sized();
  assert.equal(live(large), finish(large));
  assert.notEqual(live(large), finish(large));
});

test("JS and native fallback share memoized parsing of malformed and unterminated streams", async () => {
  const trailing = JSON.stringify(step("root", 9));
  const stdout = stream(start, "{broken", step("root", 2), final) + "\n" + trailing;
  const stderr = "native helper unavailable";
  const expected = js.inspectOpenCodeEventStream(stdout, stderr);
  const runtime = createOpenCodeEventRuntime({
    CONFIG, rustCore, runCommand: async () => ({ exitCode: 125 }),
  });
  const calls = [];
  const reader = createEventParseMemo();
  const live = reader();
  const first = live(JSON.stringify(start));
  const createEventReader = () => {
    const parse = reader();
    return line => {
      calls.push(line);
      const event = parse(line);
      if (line === JSON.stringify(start)) assert.equal(event, first);
      return event;
    };
  };
  assert.deepEqual(js.inspectOpenCodeEventStream(stdout, stderr, { createEventReader }), expected);
  calls.length = 0;
  const actual = await runtime.inspectOpenCodeEventStreamWithNativeMetrics(stdout, stderr, {
    createEventReader,
  });
  assert.deepEqual(actual, expected);
  assert.ok(calls.includes("{broken"));
  assert.ok(calls.includes(trailing));
});
