import path from "node:path";
import { treeMetrics } from "./metrics.js";
import { exec } from "./fixture.js";

const windows = process.platform === "win32";
export const resourceIntervalMs = windows ? 500 : 100;

export async function observeTree(pid, env) {
  if (!pid) return null;
  let rows;
  if (windows) {
    const executable = path.join(env.SYSTEMROOT || env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await exec(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize)\" }"],
    { env, windowsHide: true, timeout: 10000 });
    rows = stdout.trim().split(/\r?\n/).map(line => line.split(",").map(Number));
  } else {
    const { stdout } = await exec("/bin/ps", ["-axo", "pid=,ppid=,rss="], { env, timeout: 5000 });
    rows = stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number))
      .map(([pid, ppid, kib]) => [pid, ppid, kib * 1024]);
  }
  return treeMetrics(rows.filter(row => row.length === 3 && row.every(Number.isFinite))
    .map(([pid, ppid, rssBytes]) => ({ pid, ppid, rssBytes })), pid);
}

export function sampleProcessTree(transport, env, enabled) {
  if (!enabled) return async () => null;
  const peak = { observations: 0, errors: 0, peakProcesses: 0, peakTreeRssBytes: 0, intervalMs: resourceIntervalMs };
  let pending;
  function sample() {
    if (pending || !transport.pid) return;
    pending = observeTree(transport.pid, env).then(result => {
      if (!result) return;
      peak.observations++;
      peak.peakProcesses = Math.max(peak.peakProcesses, result.processes);
      peak.peakTreeRssBytes = Math.max(peak.peakTreeRssBytes, result.rssBytes);
    }).catch(() => { peak.errors++; }).finally(() => { pending = null; });
  }
  const timer = setInterval(sample, resourceIntervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    return peak;
  };
}
