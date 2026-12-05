// Optional native worktree cleanup and retention decisions.
async function runPolicy(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--worktree-policy-v1", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.action !== "string") return undefined;
  return outcome;
}

export function createWorktreePolicyNative({ runNativeCore = null } = {}) {
  return {
    async cleanupDecision(input) {
      return runPolicy(runNativeCore, { operation: "cleanupDecision", ...input });
    },
    async branchCleanupDecision(input) {
      return runPolicy(runNativeCore, { operation: "branchCleanupDecision", ...input });
    },
    async emptyRetryDecision(input) {
      if (typeof runNativeCore !== "function") return undefined;
      const outcome = await runNativeCore("--worktree-policy-v1", JSON.stringify({ operation: "emptyRetryDecision", ...input }));
      if (!outcome || typeof outcome !== "object" || typeof outcome.remove !== "boolean") return undefined;
      return outcome;
    },
    async sweepDecision(input) {
      return runPolicy(runNativeCore, { operation: "sweepDecision", ...input });
    },
  };
}
