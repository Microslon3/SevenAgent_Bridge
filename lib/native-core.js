// Optional operations in the trusted, locally configured Bridge core.
import path from "node:path";
import { createResidentCore } from "./native-core-resident.js";
import { isFullyQualifiedWindowsExe } from "./windows-process-guard.js";

const MAX_NATIVE_CORE_INPUT_BYTES = 8 * 1024 * 1024;
export const NATIVE_CORE_REQUEST_TIMEOUT_MS = 2_000;
const OPTIONAL_OPERATIONS = new Set([
  "--tools-catalog-v1",
  "--queue-ownership-v1", "--queue-heartbeat-v1", "--queue-recovery-v1",
  "--provider-route-v1",
  "--provider-route-v2",
  "--path-scope-v1",
  "--scope-contract-v1",
  "--queue-retry-v1",
  "--opencode-stream-v1",
  "--queue-requeue-v2",
  "--pipeline-store-v2",
  "--state-schema-v1",
  "--state-prune-v1",
  "--state-prune-v2",
  "--worktree-policy-v1",
  "--worktree-registry-v1",
  "--direct-run-audit-v1",
  "--state-crypto-v1",
  "--worktree-files-v1",
]);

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
  const optionalSupport = new Map();

  return async function runNativeCore(operation, input, { signal } = {}) {
    if (Buffer.byteLength(input) > MAX_NATIVE_CORE_INPUT_BYTES || signal?.aborted) return null;
    const optional = OPTIONAL_OPERATIONS.has(operation);
    const supported = optionalSupport.get(operation);
    if (supported === false) return null;
    const deadline = performance.now() + NATIVE_CORE_REQUEST_TIMEOUT_MS;
    // Detect newer operations through the original one-shot protocol so known
    // operations keep their resident connection on an older core.
    if (runResident && (!optional || supported === true)) {
      const response = await runResident(operation, input, NATIVE_CORE_REQUEST_TIMEOUT_MS, signal);
      if (response !== undefined) return response;
    }
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0 || signal?.aborted) return null;
    try {
      const result = await runCommand(executable, [operation], path.dirname(executable), remaining, {}, { input, signal });
      if (result.exitCode === 0) {
        const response = JSON.parse(result.stdout);
        if (optional) optionalSupport.set(operation, true);
        return response;
      }
      if (optional && result.exitCode === 2) optionalSupport.set(operation, false);
    } catch {
      // The caller can compute the operation through its compatibility path.
    }
    return null;
  };
}
