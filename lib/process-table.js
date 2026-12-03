// Process identity, descendant discovery, and containment evidence.
// Extracted from server.js in modularization round M-001.

import path from "node:path";
import { MAX_RECORDED_DESCENDANTS, readWindowsProcessDescendants, readWindowsProcessTable, windowsContainmentStillPossible } from "./windows-process-guard.js";

const PROCESS_TABLE_TIMEOUT_MS = 20_000;
const NATIVE_CONTAINMENT_TIMEOUT_MS = 5_000;

// Runtime dependencies are supplied by the server so imports do not initialize bridge state.
export function createProcessTableRuntime({
  runCommand,
  BRIDGE_RUNTIME_DIR,
  OPENCODE_EXE,
  CONFIG,
}) {
// One process-table read: pid, parent pid and creation time. The creation time tells a
// recorded process from a later one that reused its PID (Windows reuses PIDs quickly), which
// otherwise held a containment quarantine indefinitely or attributed a stranger's process.
const runProcessProbe = (command, args, timeoutMs, input) => runCommand(command, args, BRIDGE_RUNTIME_DIR, timeoutMs, null, { input });

async function processTable(timeoutMs = PROCESS_TABLE_TIMEOUT_MS) {
  const at = Date.now();
  if (process.platform === "win32") {
    const { ok, rows } = await readWindowsProcessTable(runProcessProbe, timeoutMs);
    return { ok, at, rows };
  }
  const listed = await runCommand("ps", ["-A", "-o", "pid=,ppid=,lstart="], BRIDGE_RUNTIME_DIR, 1000 * 20, { ...process.env, LC_ALL: "C" })
    .then((result) => (result.exitCode === 0
      ? result
      // A ps without lstart (BusyBox) still yields PID-only evidence.
      : runCommand("ps", ["-A", "-o", "pid=,ppid="], BRIDGE_RUNTIME_DIR, 1000 * 20)));
  if (listed.exitCode !== 0) return { ok: false, at, rows: [] };
  const rows = [];
  for (const line of String(listed.stdout || "").split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(.+?))?\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 0) continue;
    rows.push({ pid, ppid, createdAt: String(match[3] || "").trim() });
  }
  return { ok: true, at, rows };
}

async function processDescendants(rootPids) {
  const deadline = performance.now() + PROCESS_TABLE_TIMEOUT_MS;
  if (process.platform === "win32") {
    const native = await readWindowsProcessDescendants(runProcessProbe, rootPids, 5_000).catch(() => null);
    if (native) return native;
  }
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) return { ok: false, pids: [], processes: [] };
  const table = await processTable(remainingMs);
  if (!table.ok) return { ok: false, pids: [], processes: [] };
  const children = new Map();
  const createdAt = new Map();
  for (const { pid, ppid, createdAt: created } of table.rows) {
    createdAt.set(pid, created);
    if (pid === ppid) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = new Set();
  const roots = new Set(rootPids);
  const queue = [...rootPids];
  let complete = true;
  walk: for (let index = 0; index < queue.length; index += 1) {
    for (const child of children.get(queue[index]) || []) {
      if (found.has(child) || roots.has(child)) continue;
      if (found.size === MAX_RECORDED_DESCENDANTS) {
        complete = false;
        break walk;
      }
      found.add(child);
      queue.push(child);
    }
  }
  const pids = [...found];
  return {
    ok: complete,
    pids,
    processes: [...rootPids, ...pids].map((pid) => ({ pid, createdAt: createdAt.get(pid) || "" })),
  };
}

async function containmentRecord(result = {}) {
  const payloadPid = Number(result?.payloadProcessId || 0);
  const supervisorPid = Number(result?.supervisorProcessId || 0);
  const roots = [supervisorPid, payloadPid].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  const descendants = roots.length ? await processDescendants(roots).catch(() => ({ ok: false, pids: [], processes: [] })) : { ok: false, pids: [], processes: [] };
  const processes = (descendants.processes || []).filter((item) => item.createdAt);
  const pids = [...roots, ...descendants.pids];
  return JSON.stringify({
    pids,
    // Creation time per PID where the process table reported one. PIDs without one are
    // evidence by PID only, so reclaim stays as conservative as before for them.
    processes,
    pidOnly: processes.length < pids.length,
    complete: payloadPid > 0 && descendants.ok,
    recordedAt: Date.now(),
  });
}

// Process-table reads are cached briefly so a reclaim pass over several quarantines spawns
// the listing once. A cached table older than a record cannot prove anything about it.
let processTableProbe = null;

async function processTableNewerThan(recordedAt) {
  if (!processTableProbe || processTableProbe.at < recordedAt || Date.now() - processTableProbe.at > 1000 * 30) {
    processTableProbe = await processTable().catch(() => ({ ok: false, at: Date.now(), rows: [] }));
  }
  return processTableProbe;
}

async function recordedProcessStillRuns(pid, createdAt, recordedAt) {
  if (!containmentProcessExists(pid)) return false;
  if (!createdAt) return true;
  const table = await processTableNewerThan(recordedAt);
  if (!table.ok || table.at < recordedAt) return true;
  const row = table.rows.find((item) => item.pid === pid);
  // A live PID with no readable creation time cannot prove the identity changed.
  return !row?.createdAt || row.createdAt === createdAt;
}

function containmentProcessExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === "EPERM";
  }
}

let openCodeProcessProbe = { at: 0, running: true };

async function openCodeProcessRunning() {
  if (Date.now() - openCodeProcessProbe.at < 1000 * 30) return openCodeProcessProbe.running;
  const base = path.basename(OPENCODE_EXE).replace(/\.(exe|cmd|bat|ps1)$/i, "") || "opencode";
  let running = true;
  if (process.platform === "win32") {
    const listed = await runCommand("tasklist", ["/FO", "CSV", "/NH"], BRIDGE_RUNTIME_DIR, 1000 * 15);
    if (listed.exitCode === 0) {
      const names = new Set(String(listed.stdout || "").split(/\r?\n/).map((line) => (line.match(/^"([^"]+)"/) || [])[1]?.toLowerCase()).filter(Boolean));
      running = names.has(`${base.toLowerCase()}.exe`) || names.has("opencode.exe");
    }
  } else {
    const probe = await runCommand("pgrep", ["-x", base], BRIDGE_RUNTIME_DIR, 1000 * 15);
    running = probe.exitCode !== 1;
  }
  openCodeProcessProbe = { at: Date.now(), running };
  return running;
}

async function containmentStillPossible(containmentJson, ownerPid = 0) {
  if (process.platform === "win32") {
    const native = await windowsContainmentStillPossible(
      runProcessProbe, containmentJson, CONFIG.containmentReleaseGraceMs ?? 0, NATIVE_CONTAINMENT_TIMEOUT_MS,
    ).catch(() => true);
    if (native !== null) return native;
  }
  let info;
  try { info = JSON.parse(containmentJson); } catch { return true; }
  // Missing descendants cannot be disproved by an absent owner or OpenCode executable.
  // Do not filter malformed roots into an apparently complete recorded process set.
  if (!info || typeof info !== "object" || Array.isArray(info) || info.complete !== true
    || !Array.isArray(info.pids) || !info.pids.length
    || !info.pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) return true;
  const pids = info.pids;
  const recordedAt = info.recordedAt;
  if (!Number.isSafeInteger(recordedAt) || recordedAt <= 0) return true;
  if (info.processes !== undefined && !Array.isArray(info.processes)) return true;
  const createdAtByPid = new Map();
  for (const item of info.processes || []) {
    if (!item || !pids.includes(item.pid) || typeof item.createdAt !== "string" || !item.createdAt.trim()
      || (createdAtByPid.has(item.pid) && createdAtByPid.get(item.pid) !== item.createdAt)) return true;
    createdAtByPid.set(item.pid, item.createdAt);
  }
  for (const pid of pids) {
    if (await recordedProcessStillRuns(pid, createdAtByPid.get(pid) || "", recordedAt)) return true;
  }
  if (recordedAt > 0 && Date.now() - recordedAt < CONFIG.containmentReleaseGraceMs) return true;
  return false;
}

  return { processTable, processDescendants, containmentRecord, recordedProcessStillRuns, containmentProcessExists, openCodeProcessRunning, containmentStillPossible };
}
