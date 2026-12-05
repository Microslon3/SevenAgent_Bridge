// Optional native pipeline claim and snapshot transactions.
async function runNativePipeline(runNativeCore, request) {
  if (typeof runNativeCore !== "function" || !request.dbPath) return undefined;
  const outcome = await runNativeCore("--pipeline-store-v2", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createPipelineStoreNative({ runNativeCore = null } = {}) {
  return {
    async preparePipelineClaim({ dbPath, pipelineId }) {
      const outcome = await runNativePipeline(runNativeCore, {
        operation: "prepareClaim", dbPath, pipelineId,
      });
      if (!outcome || !["ready", "missing"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome === "ready" && (!outcome.current || typeof outcome.current !== "object")) return undefined;
      return outcome;
    },

    async commitPipelineClaim({ dbPath, pipelineId, mode, expectedRevision, ownerInstanceId, ownerGeneration,
      renewedAt = "", renewedLeaseExpiresAt = "", expectedPipelineLease = "", expectedInstanceLease = null,
      candidate = null }) {
      const outcome = await runNativePipeline(runNativeCore, {
        operation: "commitClaim", dbPath, pipelineId, mode, expectedRevision, ownerInstanceId, ownerGeneration,
        renewedAt, renewedLeaseExpiresAt, expectedPipelineLease, expectedInstanceLease, candidate,
      });
      if (!outcome || !["renewed", "claimed", "concurrent"].includes(outcome.outcome)) return undefined;
      return outcome;
    },

    async writePipelineSnapshot({ dbPath, create, expectedRevision = null, maxBytes, snapshot }) {
      const outcome = await runNativePipeline(runNativeCore, {
        operation: "writeSnapshot", dbPath, create, expectedRevision, maxBytes, snapshot,
      });
      if (!outcome) return undefined;
      if (outcome.ok === false) return outcome;
      if (!["created", "updated", "concurrent"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome === "concurrent" && !create && !Object.hasOwn(outcome, "current")) return undefined;
      return outcome;
    },
  };
}
