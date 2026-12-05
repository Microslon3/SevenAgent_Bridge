// Optional native retention/pruning transaction for the state database.
export function createStatePruneNative({ runNativeCore = null } = {}) {
  return {
    async pruneState(request) {
      if (typeof runNativeCore !== "function") return undefined;
      const outcome = await runNativeCore("--state-prune-v1", JSON.stringify(request));
      if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
      return outcome;
    },
  };
}
