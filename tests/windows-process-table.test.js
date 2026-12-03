import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createProcessTableRuntime } from "../lib/process-table.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { parseWindowsProcessRows, readWindowsProcessTable } from "../lib/windows-process-guard.js";

const guard = process.env.BRIDGE_TEST_WINDOWS_PROCESS_GUARD;
const windowsOnly = process.platform !== "win32" ? "requires Windows process identities" : false;

function configureGuard(t, value) {
  const key = "CODEX_OPENCODE_WINDOWS_PROCESS_GUARD";
  const previous = process.env[key];
  if (value) process.env[key] = value;
  else delete process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function probe(runCommand) {
  return createProcessTableRuntime({ runCommand, BRIDGE_RUNTIME_DIR: process.cwd(), OPENCODE_EXE: "opencode", CONFIG: {} });
}

test("the native snapshot preserves PID, parent PID and exact FILETIME for a running process", { skip: windowsOnly }, () => {
  assert.ok(guard, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  const native = execFileSync(guard, ["--process-table"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const legacy = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}'; "$($p.ProcessId),$($p.ParentProcessId),$($p.CreationDate.ToFileTimeUtc())"`,
  ], { encoding: "utf8", timeout: 20_000, windowsHide: true }).trim();
  assert.match(legacy, /^\d+,\d+,\d+$/);
  assert.equal(native.split(/\r?\n/).find((row) => row.startsWith(`${process.pid},`)), legacy);
  const framed = execFileSync(guard, ["--process-table", "--with-count"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const lines = framed.trimEnd().split(/\r?\n/);
  assert.equal(lines.pop(), `complete,${lines.length}`);
});

test("the bridge falls back when a native snapshot fails or is incomplete", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const legacyRow = `${process.pid},1,133000000000000000`;
  for (const nativeResult of [
    { exitCode: 1, stdout: "" },
    { exitCode: 0, stdout: "9,1,133000000000000000\ncomplete,1\n" },
    { exitCode: 0, stdout: `${legacyRow}\ncorrupt\ncomplete,2\n` },
    { exitCode: 0, stdout: `${legacyRow}\n${process.pid},1,\ncomplete,2\n` },
    { exitCode: 0, stdout: `${process.pid},1,9223372036854775808\ncomplete,1\n` },
    { exitCode: 0, stdout: `${process.pid},1,123\ncomplete,1\n` },
    { exitCode: 0, stdout: `${legacyRow}` },
    { exitCode: 0, stdout: `${legacyRow}\ncomplete,2\n` },
    { exitCode: 0, stdout: `${legacyRow}\ncomplete,1` },
  ]) {
    const calls = [];
    const runtime = probe(async (command, args) => {
      calls.push({ command, args });
      if (command === executable) return nativeResult;
      return { exitCode: 0, stdout: legacyRow };
    });
    const snapshot = await runtime.processTable();
    assert.ok(snapshot.ok);
    assert.deepEqual(snapshot.rows, [{ pid: process.pid, ppid: 1, createdAt: "133000000000000000" }]);
    assert.deepEqual(calls.map(({ command }) => command), [executable, "powershell.exe"]);
    assert.deepEqual(calls[0].args, ["--process-table", "--with-count"]);
  }
});

test("the native and PowerShell probes share the caller's timeout", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const calls = [];
  const snapshot = await readWindowsProcessTable(async (command, args, timeoutMs) => {
    calls.push({ command, timeoutMs });
    await delay(timeoutMs + 10);
    return { exitCode: 1, stdout: "" };
  }, 50);
  assert.equal(snapshot.ok, false);
  assert.deepEqual(calls, [{ command: executable, timeoutMs: 50 }]);
});

test("an unknown creation time cannot clear a live recorded process", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const calls = [];
  const runtime = probe(async (command) => {
    calls.push(command);
    return { exitCode: 0, stdout: `${process.pid},1,\ncomplete,1\n` };
  });
  assert.equal(await runtime.recordedProcessStillRuns(process.pid, "133000000000000000", Date.now() - 10), true);
  assert.deepEqual(calls, [executable]);
});

test("containment evidence consumes the native descendant result without listing the whole table in Node", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const calls = [];
  const processes = [
    { pid: 101, createdAt: "133000000000000000" },
    { pid: 102, createdAt: "133000000000010000" },
    { pid: 103, createdAt: "" },
  ];
  const runtime = probe(async (command, args) => {
    calls.push({ command, args });
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, pids: [103], processes }) };
  });
  const record = JSON.parse(await runtime.containmentRecord({ supervisorProcessId: 101, payloadProcessId: 102 }));
  assert.deepEqual(calls, [{ command: executable, args: ["--process-descendants", String(process.pid), "101", "102"] }]);
  assert.deepEqual(record.pids, [101, 102, 103]);
  assert.deepEqual(record.processes, processes.slice(0, 2));
  assert.equal(record.pidOnly, true);
  assert.equal(record.complete, true);
});

test("Windows containment evidence agrees across native and legacy probes for a real descendant", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  assert.ok(guard, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  configureGuard(t, guard);
  const tree = spawn(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    const worker = spawn(process.execPath, ['-e', 'console.log(process.pid); process.stdin.resume();'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    worker.stdout.pipe(process.stdout);
    process.stdin.resume();
    process.stdin.on('end', () => worker.stdin.end());
  `], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const finished = once(tree, "close");
  tree.stdin.on("error", () => {});
  t.after(() => {
    tree.stdin.end();
    return finished;
  });
  const [line] = await once(tree.stdout, "data");
  const descendant = Number(String(line).trim());
  assert.ok(Number.isInteger(descendant) && descendant > 0);
  const calls = [];
  const runtime = probe(async (command, args, _cwd, timeout) => {
    calls.push(args[0]);
    const result = spawnSync(command, args, { timeout, encoding: "utf8", windowsHide: true });
    return { exitCode: result.status, stdout: result.stdout };
  });
  // Windows can retain old parent PIDs in other live processes after PID reuse.
  // Compare the owned fixture identities rather than asserting sole use of a PID.
  const treePids = new Set([tree.pid, descendant]);
  for (const [result, complete] of [
    [{ payloadProcessId: tree.pid }, true],
    [{ supervisorProcessId: tree.pid, payloadProcessId: descendant }, true],
    [{ supervisorProcessId: tree.pid }, false],
  ]) {
    process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD = guard;
    calls.length = 0;
    const nativeRecord = JSON.parse(await runtime.containmentRecord(result));
    assert.deepEqual(calls, ["--process-descendants"]);
    assert.deepEqual(nativeRecord.pids.filter((pid) => treePids.has(pid)), [tree.pid, descendant]);
    assert.equal(nativeRecord.complete, complete);
    const nativeIdentities = nativeRecord.processes.filter(({ pid }) => treePids.has(pid));
    assert.equal(nativeIdentities.length, 2);
    assert.ok(nativeIdentities.every(({ createdAt }) => createdAt));

    delete process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD;
    const legacyRecord = JSON.parse(await runtime.containmentRecord(result));
    assert.ok(legacyRecord.recordedAt >= nativeRecord.recordedAt);
    assert.equal(legacyRecord.complete, complete);
    assert.deepEqual(legacyRecord.pids.filter((pid) => treePids.has(pid)), [tree.pid, descendant]);
    assert.deepEqual(nativeIdentities, legacyRecord.processes.filter(({ pid }) => treePids.has(pid)));
  }
});

test("Windows containment evidence stays incomplete when the descendant list reaches its limit", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const childPids = Array.from({ length: 4097 }, (_, index) => 100_000 + index);
  const calls = [];
  const rows = [`${process.pid},1,`, ...childPids.map((pid) => `${pid},${process.pid},`)].join("\n");
  const runtime = probe(async (command, args) => {
    calls.push(args[0]);
    if (args[0] === "--process-descendants") return { exitCode: 0, stdout: '{"ok":true,"pids":[0],"processes":[]}' };
    assert.equal(command, executable);
    return { exitCode: 0, stdout: `${rows}\ncomplete,${childPids.length + 1}\n` };
  });
  const record = JSON.parse(await runtime.containmentRecord({ payloadProcessId: process.pid }));
  assert.deepEqual(calls, ["--process-descendants", "--process-table"]);
  assert.equal(record.pids.length, 4097);
  assert.equal(record.complete, false);
});

test("Windows reclaim delegates the original record and retains quarantine without a complete native verdict", { skip: windowsOnly }, async (t) => {
  const executable = "C:\\fixture\\guard.exe";
  configureGuard(t, executable);
  const evidence = JSON.stringify({ pids: [process.pid], complete: true, recordedAt: Date.now() - 10 });
  for (const [reply, possible] of [
    [{ stdout: "gone\n", exitCode: 0 }, false],
    [{ stdout: "possible\n", exitCode: 0 }, true],
    [{ stdout: "gone", exitCode: 0 }, true],
    [{ stdout: "gone\n\n", exitCode: 0 }, true],
    [{ stdout: "gone\n", exitCode: 125 }, true],
    [new Error("guard unavailable"), true],
  ]) {
    const calls = [];
    const runtime = probe(async (command, args, _cwd, _timeout, _env, options) => {
      calls.push({ command, args, input: options?.input?.toString("utf8") });
      if (reply instanceof Error) throw reply;
      return reply;
    });
    assert.equal(await runtime.containmentStillPossible(evidence), possible);
    assert.deepEqual(calls, [{ command: executable, args: ["--check-containment", "0", String(Buffer.byteLength(evidence))], input: evidence }]);
  }
});

test("Windows native reclaim checks a real live process and an exited fixture against saved records", { skip: windowsOnly, timeout: 20_000 }, async (t) => {
  assert.ok(guard, "Set BRIDGE_TEST_WINDOWS_PROCESS_GUARD to a built guard executable.");
  configureGuard(t, guard);
  const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
  const phases = [];
  const runtime = createProcessTableRuntime({
    runCommand: (...args) => { phases.push(args[1][0]); return runCommand(...args); },
    BRIDGE_RUNTIME_DIR: process.cwd(), OPENCODE_EXE: "unused", CONFIG: { containmentReleaseGraceMs: 1_000 },
  });
  const child = spawn(process.execPath, ["-e", 'process.stdin.resume(); console.log("ready");'], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  const exited = once(child, "close");
  child.stdin.on("error", () => {});
  t.after(() => { child.stdin.end(); return exited; });
  await once(child.stdout, "data");
  const snapshot = await runCommand(guard, ["--process-table"], process.cwd(), 5_000);
  assert.equal(snapshot.exitCode, 0, snapshot.stderr);
  const rows = new Map(parseWindowsProcessRows(snapshot.stdout, true).map(({ pid, createdAt }) => [pid, createdAt]));
  const matching = rows.get(process.pid);
  const childCreationTime = rows.get(child.pid);
  assert.ok(matching && childCreationTime);
  const stale = (BigInt(matching) + 10n).toString();
  const recordedAt = Date.now() - 5_000;
  const evidence = (pid, createdAt, extra) => JSON.stringify({
    pids: [pid], complete: true, recordedAt,
    ...(createdAt === undefined ? {} : { processes: [{ pid, createdAt }] }), ...extra,
  });
  const childEvidence = evidence(child.pid, childCreationTime);
  assert.equal(await runtime.containmentStillPossible(childEvidence), true);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);

  const cases = [
    [childEvidence, false],
    [evidence(process.pid, matching), true],
    [evidence(process.pid, stale), false],
    [evidence(process.pid), true],
    [evidence(process.pid, stale, { recordedAt: Date.now() + 60_000 }), true],
    [evidence(process.pid, stale, { complete: false }), true],
  ];
  for (const [record, expected] of cases) assert.equal(await runtime.containmentStillPossible(record), expected);
  assert.deepEqual(phases, Array(cases.length + 1).fill("--check-containment"));
  assert.equal(await runtime.containmentStillPossible(evidence(process.pid, "unknown-old-timestamp")), true);

  delete process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD;
  for (const [record, expected] of cases) assert.equal(await runtime.containmentStillPossible(record), expected);
});
