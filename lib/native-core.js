// Optional operations in the trusted, locally configured Bridge core.
import path from "node:path";
import { createResidentCore } from "./native-core-resident.js";
import { isFullyQualifiedWindowsExe } from "./windows-process-guard.js";

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 2_000;

export function createNativeCoreRunner({
  runCommand,
  rustCore = process.env.CODEX_OPENCODE_RUST_CORE,
  reuseProcess = false,
  spawnWorker,
} = {}) {
  const executable = typeof rustCore === "string" ? rustCore.trim() : "";
  if (!runCommand || !executable
    || !(process.platform === "win32" ? isFullyQualifiedWindowsExe(executable) : path.isAbsolute(executable))) {
    return null;
  }

  const runResident = reuseProcess ? createResidentCore(executable, spawnWorker) : null;
  let supportsCatalog;

  return async function runNativeCore(operation, input, { signal } = {}) {
    if (Buffer.byteLength(input) > MAX_INPUT_BYTES || signal?.aborted) return null;
    const catalog = operation === "--tools-catalog-v1";
    if (catalog && supportsCatalog === false) return null;
    const deadline = performance.now() + REQUEST_TIMEOUT_MS;
    // Probe the new opcode on a separate process. Older cores can continue serving
    // metrics, patches and validation over their already-open resident channel.
    if (runResident && (!catalog || supportsCatalog === true)) {
      const response = await runResident(operation, input, REQUEST_TIMEOUT_MS, signal);
      if (response !== undefined) return response;
    }
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0 || signal?.aborted) return null;
    try {
      const result = await runCommand(executable, [operation], path.dirname(executable), remaining, {}, { input, signal });
      if (result.exitCode === 0) {
        const response = JSON.parse(result.stdout);
        if (catalog) supportsCatalog = true;
        return response;
      }
      if (catalog && result.exitCode === 2) supportsCatalog = false;
    } catch {
      // The caller can compute the operation through its compatibility path.
    }
    return null;
  };
}
