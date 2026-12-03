// Optional operations in the trusted, locally configured Bridge core.
import path from "node:path";
import { isFullyQualifiedWindowsExe } from "./windows-process-guard.js";

const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export function createNativeCoreRunner({ runCommand, rustCore = process.env.CODEX_OPENCODE_RUST_CORE } = {}) {
  const executable = typeof rustCore === "string" ? rustCore.trim() : "";
  if (!runCommand || !executable
    || !(process.platform === "win32" ? isFullyQualifiedWindowsExe(executable) : path.isAbsolute(executable))) {
    return null;
  }

  return async function runNativeCore(operation, input, { signal } = {}) {
    if (Buffer.byteLength(input) > MAX_INPUT_BYTES || signal?.aborted) return null;
    try {
      const result = await runCommand(executable, [operation], path.dirname(executable), 2_000, {}, { input, signal });
      if (result.exitCode === 0) return JSON.parse(result.stdout);
    } catch {
      // The caller can compute the operation through its compatibility path.
    }
    return null;
  };
}
