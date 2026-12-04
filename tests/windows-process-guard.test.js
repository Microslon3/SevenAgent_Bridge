import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWindowsProcessRows } from "../lib/windows-process-guard.js";
import { MAX_PAYLOAD_STDIN_BYTES } from "../lib/process-input.js";

const supervisor = fileURLToPath(new URL("../bin/process-supervisor.js", import.meta.url));
const guard = process.env.BRIDGE_TEST_WINDOWS_PROCESS_GUARD;
const windowsOnly = process.platform !== "win32" ? "requires Windows Job Objects" : false;
const ownerExitTimeoutMs = 10_000;

function launch(t, { native = true, guardPath = guard, command = process.execPath, args, cwd, payloadEnv, supervisorPath, stdinText, timeoutMs = 15_000, watchdogMs, watchdogDeadlineAt }) {
  if (native) assert.ok(guardPath, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  const nativeSettings = /^(path|pathext|systemroot|windir|psmodulepath|temp|tmp)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => nativeSettings.test(key)));
  if (supervisorPath !== undefined) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
    env[pathKey] = supervisorPath;
  }
  if (native) env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD = guardPath;
  const child = spawn(process.execPath, [supervisor], {
    cwd: path.dirname(supervisor), env, windowsHide: true,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  child.stdin.on("error", () => {});
  const events = [];
  const lines = createInterface({ input: child.stdio[3] });
  lines.on("line", (line) => {
    const event = JSON.parse(line);
    events.push(event);
    if (event.type === "ready") {
      const deadlineAt = watchdogDeadlineAt ?? (watchdogMs ? Date.now() + watchdogMs : undefined);
      child.stdin.write(`${JSON.stringify({ type: "launch", command, args, cwd, env: payloadEnv, stdinText, timeoutMs, watchdogMs, watchdogDeadlineAt: deadlineAt })}\n`);
    }
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  return { child, finished, events, output: () => ({ stdout, stderr }) };
}

async function eventually(fn, message, timeoutMs = ownerExitTimeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = fn();
    if (result) return result;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function stillRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

const normalFixture = [
  "-e", "console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(1) })); console.error('fixture stderr'); process.exitCode = 23;",
  "--", "spaces and &", "", 'a"b', "c\\", "λ",
];

const descendantFixture = ["-e", `
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ["-e", "console.log(process.pid); setTimeout(() => {}, 16000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  child.stdout.once('data', () => console.log(JSON.stringify({ parent: process.pid, descendant: child.pid })));
  setTimeout(() => {}, 16000);
`];

async function liveTree(harness) {
  const line = await eventually(() => {
    const marker = harness.output().stdout.match(/^\{.*\}\r?$/m)?.[0];
    if (marker) return marker;
    assert.equal(harness.child.exitCode, null, `Supervisor exited before the fixture was ready: ${JSON.stringify(harness.events)} ${harness.output().stderr}`);
  }, "Test descendant never reached its ready marker.");
  const { parent, descendant } = JSON.parse(line);
  const guardPid = harness.events.find((event) => event.type === "launched")?.payloadPid;
  assert.ok(Number.isInteger(guardPid));
  assert.notEqual(parent, guardPid);
  assert.ok(stillRunning(parent));
  assert.ok(stillRunning(descendant));
  return [guardPid, parent, descendant];
}

test("guarded launch preserves normal exit, literal arguments and streams", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  for (const native of [false, true]) {
    const harness = launch(t, { native, args: normalFixture });
    await harness.finished;
    const { stdout, stderr } = harness.output();
    const { pid, args } = JSON.parse(stdout);
    assert.deepEqual(args, normalFixture.slice(3));
    assert.equal(stderr.trim(), "fixture stderr");
    const exit = harness.events.find((event) => event.type === "exit");
    assert.equal(exit.payloadExitCode, 23);
    assert.equal(exit.payloadPid === pid, !native, "The opt-in route must run a separate native guard.");
  }
});

test("the supervisor sends multiline UTF-8 once on the payload's private stdin", { timeout: 20_000 }, async (t) => {
  const marker = "PRIVATE_STDIN_FIXTURE_79ee";
  const stdinText = `-${marker}\nКириллица и 🧪\n${"line with trailing space \n".repeat(5000)}last  `;
  const expected = createHash("sha256").update(stdinText, "utf8").digest("hex");
  const args = ["-e", `const digest=require('node:crypto').createHash('sha256');
    process.stdin.on('data', chunk=>digest.update(chunk));
    process.stdin.on('end', ()=>console.log(JSON.stringify({ args:process.argv.slice(1), sha256:digest.digest('hex') })));`];
  for (const native of process.platform === "win32" ? [false, true] : [false]) {
    const harness = launch(t, { native, args, stdinText });
    await harness.finished;
    const output = JSON.parse(harness.output().stdout);
    assert.deepEqual(output.args, []);
    assert.equal(output.sha256, expected);
    const exit = harness.events.find(event => event.type === "exit");
    assert.equal(exit.payloadExitCode, 0);
    assert.doesNotMatch(JSON.stringify(harness.events) + harness.output().stderr, new RegExp(marker));
  }
});

test("a closed payload input fails without including the input in diagnostics", { timeout: 20_000 }, async t => {
  const marker = "PRIVATE_STDIN_CLOSED_FIXTURE";
  const stdinText = marker.padEnd(MAX_PAYLOAD_STDIN_BYTES, "x");
  const args = ["-e", "process.exit(0);"];
  for (const native of process.platform === "win32" ? [false, true] : [false]) {
    const harness = launch(t, { native, args, stdinText });
    await harness.finished;
    const exit = harness.events.find(event => event.type === "exit");
    assert.equal(exit.reason, "payload_input_closed", `native guard: ${native}`);
    assert.doesNotMatch(JSON.stringify(harness.events) + harness.output().stderr, new RegExp(marker));
  }
});

test("the native timeout still terminates a payload that never consumes its input", { skip: windowsOnly, timeout: 15_000 }, async t => {
  const harness = launch(t, { stdinText: "x".repeat(MAX_PAYLOAD_STDIN_BYTES),
    args: ["-e", "setInterval(() => {}, 8000);"], timeoutMs: 1000 });
  await harness.finished;
  const exit = harness.events.find(event => event.type === "exit");
  assert.equal(exit.reason, "timeout");
  assert.equal(exit.treeTerminationConfirmed, true);
});

test("the native dispatcher resolves Windows commands in the requested cwd and PATH", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "bridge-dispatch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const nodeDir = path.dirname(process.execPath);
  const nodeName = path.basename(process.execPath, ".exe");
  const args = ["-e", "console.log(JSON.stringify({ pid: process.pid, cwd: process.cwd(), marker: process.env.BRIDGE_DISPATCH_MARKER, path: process.env.PATH }))"];
  for (const options of [
    { command: nodeName, cwd, payloadEnv: { Path: nodeDir, BRIDGE_DISPATCH_MARKER: "from PATH" } },
    { command: `.\\${nodeName}.exe`, cwd: nodeDir, payloadEnv: { Path: "", BRIDGE_DISPATCH_MARKER: "relative" } },
    { command: nodeName, cwd, payloadEnv: { BRIDGE_DISPATCH_MARKER: "inherited lookup" } },
  ]) {
    for (const native of [true, false]) {
      const harness = launch(t, { ...options, args, supervisorPath: nodeDir, native });
      await harness.finished;
      const exit = harness.events.find((event) => event.type === "exit");
      assert.equal(exit.payloadExitCode, 0, harness.output().stderr);
      const payload = JSON.parse(harness.output().stdout);
      assert.equal(payload.pid !== exit.payloadPid, native);
      assert.equal(payload.cwd.toLowerCase(), options.cwd.toLowerCase());
      assert.equal(payload.marker, options.payloadEnv.BRIDGE_DISPATCH_MARKER);
      assert.equal(payload.path, options.payloadEnv.Path ?? nodeDir);
    }
  }
});

test("the native dispatcher rejects direct batch scripts and keeps qualified lookup local", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "bridge-dispatch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, "fixture.cmd");
  await writeFile(script, "@echo unexpected batch execution\r\n");
  for (const [command, code] of [[script, "EINVAL"], [".\\node.exe", "ENOENT"]]) {
    const harness = launch(t, { command, cwd, payloadEnv: { Path: path.dirname(process.execPath) }, args: [] });
    await harness.finished;
    const exit = harness.events.find((event) => event.type === "exit");
    assert.equal(exit.reason, "spawn_failed", JSON.stringify(exit));
    assert.equal(exit.spawnErrorCode, code);
    assert.equal(harness.output().stdout, "");
  }
});

test("timeout terminates the native guard and its test descendants", { skip: windowsOnly, timeout: 25_000 }, async (t) => {
  const harness = launch(t, { args: descendantFixture, timeoutMs: 5_000 });
  const pids = await liveTree(harness);
  await harness.finished;
  const exit = harness.events.find((event) => event.type === "exit");
  assert.equal(exit.reason, "timeout");
  assert.equal(exit.guardTimer, "timeout");
  assert.equal(exit.payloadExitCode, 124);
  assert.equal(exit.jobObject, "empty", JSON.stringify(exit));
  assert.equal(exit.treeTerminationConfirmed, true);
  await eventually(() => pids.every((pid) => !stillRunning(pid)), "The timed-out job still has live processes.");
});

test("heartbeat renews the Rust watchdog until the owner stops sending it", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const watchdogMs = 3_000;
  const harness = launch(t, { args: descendantFixture, watchdogMs });
  const pids = await liveTree(harness);
  const heartbeat = () => harness.child.stdin.write(`${JSON.stringify({ type: "heartbeat", deadlineAt: Date.now() + watchdogMs })}\n`);
  heartbeat();
  const timer = setInterval(heartbeat, 100);
  t.after(() => clearInterval(timer));
  await delay(watchdogMs + 300);
  assert.ok(pids.every(stillRunning), "The tree must outlive the initial watchdog deadline.");
  clearInterval(timer);
  await harness.finished;
  const exit = harness.events.find((event) => event.type === "exit");
  assert.equal(exit.reason, "watchdog_expired");
  assert.equal(exit.guardTimer, "watchdog_expired");
  assert.equal(exit.payloadExitCode, 70);
  assert.equal(exit.jobObject, "empty", JSON.stringify(exit));
  assert.equal(exit.treeTerminationConfirmed, true);
  assert.equal(exit.terminationBestEffortSucceeded, true);
  await eventually(() => pids.every((pid) => !stillRunning(pid)), "The expired watchdog left live processes.");
});

test("cancelling a running payload uses its Windows Job Object", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const harness = launch(t, { args: descendantFixture });
  const pids = await liveTree(harness);
  harness.child.stdin.write(`${JSON.stringify({ type: "terminate", reason: "cancelled" })}\n`);
  await harness.finished;
  const exit = harness.events.find((event) => event.type === "exit");
  assert.equal(exit.reason, "cancelled");
  assert.equal(exit.containmentGuarantee, "windows_job_object", JSON.stringify(exit));
  assert.equal(exit.jobObject, "empty", JSON.stringify(exit));
  assert.equal(exit.treeTerminationConfirmed, true);
  assert.equal(Object.hasOwn(exit, "taskkill"), false);
  assert.equal(exit.terminationBestEffortSucceeded, true);
  await eventually(() => pids.every((pid) => !stillRunning(pid)), "A process survived cancellation of its job object.");
});

test("forced supervisor exit closes the job and its test descendants", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const harness = launch(t, { args: descendantFixture });
  const pids = await liveTree(harness);
  assert.ok(harness.child.kill(), "The test must terminate its own supervisor.");
  await harness.finished;
  await eventually(() => pids.every((pid) => !stillRunning(pid)), "A process survived its supervisor's forced exit.");
});

test("normal payload exit closes any remaining descendants", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const args = ["-e", `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'console.log(process.pid); setTimeout(() => {}, 16000)'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.once('data', () => { console.log(child.pid); process.exit(19); });
  `];
  const harness = launch(t, { args });
  await harness.finished;
  assert.equal(harness.events.find((event) => event.type === "exit").payloadExitCode, 19);
  const pid = Number(harness.output().stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  await eventually(() => !stillRunning(pid), "A process survived normal exit of its payload.");
});

test("the guard reports an unavailable payload executable", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  const harness = launch(t, { command: path.join(path.dirname(process.execPath), "bridge-test-missing-payload.exe"), args: [] });
  await harness.finished;
  const exit = harness.events.find((event) => event.type === "exit");
  assert.equal(exit.launched, false);
  assert.equal(exit.reason, "spawn_failed");
  assert.equal(exit.spawnErrorCode, "ENOENT");
  assert.match(harness.output().stderr, /bridge-windows-process-guard:.*spawn/i);
});

test("relative and drive-relative guard paths refuse a guarded payload", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  for (const guardPath of ["bridge-windows-process-guard.exe", "\\bridge-windows-process-guard.exe"]) {
    const harness = launch(t, { guardPath, args: normalFixture });
    await harness.finished;
    const exit = harness.events.find((event) => event.type === "exit");
    assert.equal(exit.launched, false);
    assert.equal(exit.reason, "spawn_failed");
    assert.equal(exit.spawnErrorCode, "invalid_windows_process_guard");
    assert.equal(harness.output().stdout, "");
  }
});

test("the native guard refuses an expired launch deadline", { skip: windowsOnly, timeout: 15_000 }, async (t) => {
  assert.ok(guard, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  const pipe = `\\\\.\\pipe\\sevenagent-guard-${randomBytes(16).toString("hex")}`;
  const token = randomBytes(16).toString("hex");
  let report = "";
  const server = createServer((socket) => socket.setEncoding("ascii").on("data", (text) => { report += text; }));
  await once(server.listen(pipe), "listening");
  t.after(() => server.close());
  const child = spawn(guard, [pipe, "1", "--", process.execPath, "-e", "console.log('payload ran')"], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  child.stdin.write(token);
  const [code] = await once(child, "close");
  await eventually(() => report.endsWith("\n"), "No authenticated launch status was received.");
  assert.equal(code, 125);
  assert.equal(report, `${token} failed:durable_launch_authority_expired\n`);
  assert.equal(stdout, "");
});

test("verified termination rejects stale FILETIME and malformed batches before acting", { skip: windowsOnly, timeout: 25_000 }, async (t) => {
  assert.ok(guard, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore", windowsHide: true,
  });
  const exited = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return exited;
  });
  const run = (args, input) => spawnSync(guard, args, { input, encoding: "utf8", timeout: 4_000, windowsHide: true });
  const snapshot = run(["--process-table"]);
  assert.equal(snapshot.status, 0, snapshot.error?.message || snapshot.stderr);
  const identity = parseWindowsProcessRows(snapshot.stdout, true).find(({ pid }) => pid === child.pid);
  assert.ok(identity?.createdAt);

  const target = `${child.pid},${identity.createdAt}\n`;
  const duplicate = run(["--terminate-verified"], target.repeat(2));
  assert.equal(duplicate.status, 125, duplicate.error?.message || duplicate.stderr);
  assert.equal(duplicate.stdout, "");
  assert.ok(stillRunning(child.pid));

  const stale = run(["--terminate-verified"], `${child.pid},${BigInt(identity.createdAt) + 10n}\n`);
  assert.equal(stale.status, 0, stale.error?.message || stale.stderr);
  assert.equal(stale.stdout.trim(), `gone ${child.pid}`);
  assert.ok(stillRunning(child.pid));

  const current = run(["--terminate-verified"], target);
  assert.equal(current.status, 0, current.error?.message || current.stderr);
  assert.equal(current.stdout.trim(), `killed ${child.pid}`);
  assert.deepEqual(await exited, [0, null]);
});
