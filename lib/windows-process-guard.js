import path from "node:path";

export function isFullyQualifiedWindowsExe(file) {
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])/i.test(file) &&
    path.win32.extname(file).toLowerCase() === ".exe";
}

const MAX_WINDOWS_PID = 0xffff_ffff;
const UNIX_EPOCH_FILETIME = 116_444_736_000_000_000n;
const MAX_SIGNED_FILETIME = 9_223_372_036_854_775_807n;
export const MAX_RECORDED_DESCENDANTS = 4096;
const MAX_CONTAINMENT_RECORD_BYTES = 1024 * 1024;
const WINDOWS_PROCESS_TABLE_SCRIPT = 'Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { \'\' }; "$($_.ProcessId),$($_.ParentProcessId),$c" }';

export function parseWindowsProcessRows(stdout, strict = false) {
  const rows = [];
  const seen = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+),(\d+),(\d*)\s*$/.exec(line);
    if (!match) {
      if (strict) return null;
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const createdAt = match[3];
    const ticks = createdAt && createdAt.length <= 19 ? BigInt(createdAt) : 0n;
    const valid = pid > 0 && pid <= MAX_WINDOWS_PID && ppid <= MAX_WINDOWS_PID
      && (!createdAt || (ticks > 0n && ticks <= MAX_SIGNED_FILETIME))
      && (!strict || !createdAt || (ticks >= UNIX_EPOCH_FILETIME && ticks % 10n === 0n && !createdAt.startsWith("0")))
      && !seen.has(pid);
    if (!valid) {
      if (strict) return null;
      continue;
    }
    seen.add(pid);
    rows.push({ pid, ppid, createdAt });
  }
  return rows;
}

function parseCompleteNativeProcessRows(stdout) {
  const framed = /\r?\ncomplete,([1-9]\d*)\r?\n$/.exec(stdout);
  if (!framed || framed.index + framed[0].length !== stdout.length) return null;
  const rows = parseWindowsProcessRows(stdout.slice(0, framed.index), true);
  return rows?.length === Number(framed[1]) ? rows : null;
}

export async function readWindowsProcessDescendants(run, roots, timeoutMs) {
  const guard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD || "";
  const validPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= MAX_WINDOWS_PID;
  if (!isFullyQualifiedWindowsExe(guard) || !roots.length || !roots.every(validPid)) return null;

  const reply = await run(guard, ["--process-descendants", String(process.pid), ...roots.map(String)], timeoutMs);
  if (reply.exitCode !== 0) return null;
  let result;
  try { result = JSON.parse(reply.stdout); } catch { return null; }
  const { ok, pids, processes } = result || {};
  if (typeof ok !== "boolean" || !Array.isArray(pids) || pids.length > MAX_RECORDED_DESCENDANTS || !Array.isArray(processes)) return null;
  const rootsSet = new Set(roots);
  if (new Set(pids).size !== pids.length || pids.some((pid) => !validPid(pid) || rootsSet.has(pid))) return null;
  const expectedPids = [...roots, ...pids];
  if (processes.length !== expectedPids.length || processes.some((item, index) => {
    if (item?.pid !== expectedPids[index] || typeof item.createdAt !== "string") return true;
    if (item.createdAt === "") return false;
    if (!/^[1-9]\d{0,18}$/.test(item.createdAt)) return true;
    const ticks = BigInt(item.createdAt);
    return ticks < UNIX_EPOCH_FILETIME || ticks > MAX_SIGNED_FILETIME || ticks % 10n !== 0n;
  })) return null;
  return { ok, pids, processes };
}

export async function windowsContainmentStillPossible(run, evidence, graceMs, timeoutMs) {
  const guard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD || "";
  if (!isFullyQualifiedWindowsExe(guard)) return null;
  if (typeof evidence !== "string" || !Number.isSafeInteger(graceMs) || graceMs < 0) return true;
  const length = Buffer.byteLength(evidence);
  if (!length || length > MAX_CONTAINMENT_RECORD_BYTES) return true;
  const reply = await run(guard, ["--check-containment", String(graceMs), String(length)], timeoutMs, Buffer.from(evidence));
  return reply.exitCode !== 0 || (reply.stdout !== "gone\n" && reply.stdout !== "gone\r\n");
}

// Match the existing CIM view, but prefer the native guard when installed. Both attempts
// share the caller's time budget. A truncated or partial native listing proves nothing.
export async function readWindowsProcessTable(run, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  const guard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD || "";
  if (isFullyQualifiedWindowsExe(guard)) {
    const nativeBudget = Math.min(timeoutMs, 5_000, Math.max(1_000, Math.floor(timeoutMs / 3)));
    const native = await run(guard, ["--process-table", "--with-count"], nativeBudget);
    const rows = native.exitCode === 0 ? parseCompleteNativeProcessRows(String(native.stdout || "")) : null;
    if (rows?.some(({ pid }) => pid === process.pid)) return { ok: true, rows, source: "rust" };
  }
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) return { ok: false, rows: [], source: "" };
  const legacy = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_TABLE_SCRIPT], remainingMs);
  const ok = legacy.exitCode === 0;
  return { ok, rows: ok ? parseWindowsProcessRows(legacy.stdout) : [], source: "powershell" };
}
