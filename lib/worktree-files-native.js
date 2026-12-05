// Optional native worktree directory measurement and discovery.
async function runFiles(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--worktree-files-v1", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createWorktreeFilesNative({ runNativeCore = null } = {}) {
  return {
    async measure({ root, maxBytes, maxEntries }) {
      const outcome = await runFiles(runNativeCore, { operation: "measure", root, maxBytes, maxEntries });
      if (!outcome || outcome.ok !== true) return undefined;
      if (!Number.isSafeInteger(outcome.bytes) || outcome.bytes < 0) return undefined;
      return outcome;
    },
    async discover({ root, knownPaths, maxBytes, maxEntries }) {
      const outcome = await runFiles(runNativeCore, {
        operation: "discover", root, knownPaths, maxBytes, maxEntries,
      });
      if (!outcome || outcome.ok !== true || !Array.isArray(outcome.rows)) return undefined;
      for (const row of outcome.rows) {
        if (typeof row?.path !== "string" || !["retained", "cleanup_failed"].includes(row.status)
          || !Number.isSafeInteger(row.measuredBytes) || row.measuredBytes < 0) return undefined;
      }
      return outcome;
    },
  };
}
