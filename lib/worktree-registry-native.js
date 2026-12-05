// Optional native worktree artifact registry transactions.
async function runNativeRegistry(runNativeCore, request) {
  if (typeof runNativeCore !== "function" || !request.dbPath) return undefined;
  const outcome = await runNativeCore("--worktree-registry-v1", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createWorktreeRegistryNative({ runNativeCore = null } = {}) {
  return {
    async status({ dbPath, worktreePath, cwd }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "status", dbPath, worktreePath, cwd,
      });
      return outcome?.ok && typeof outcome.status === "string" ? outcome.status : undefined;
    },
    async reconcile({ dbPath, cwd, now, discovered, present }) {
      return runNativeRegistry(runNativeCore, {
        operation: "reconcile", dbPath, cwd, now, discovered, present,
      });
    },
    async reserve({ dbPath, cwd, worktreePath, branch, jobId, now, maxCount, maxBytes, retainedStatuses }) {
      return runNativeRegistry(runNativeCore, {
        operation: "reserve", dbPath, cwd, worktreePath, branch, jobId, now,
        maxCount, maxBytes, retainedStatuses,
      });
    },
    async markState({ dbPath, worktreePath, cwd, status, measuredBytes = null, now }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "markState", dbPath, worktreePath, cwd, status, measuredBytes, now,
      });
      return outcome?.ok === true;
    },
    async deleteCreating({ dbPath, worktreePath, cwd }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "deleteCreating", dbPath, worktreePath, cwd,
      });
      return outcome?.ok === true;
    },
    async list({ dbPath, retainedStatuses, jobId = "" }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "list", dbPath, retainedStatuses, jobId,
      });
      return outcome?.ok && Array.isArray(outcome.rows) ? outcome.rows : undefined;
    },
    async recoverClaims({ dbPath, now, aliveJobIds }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "recoverClaims", dbPath, now, aliveJobIds,
      });
      return outcome?.ok && Array.isArray(outcome.recovered) ? outcome.recovered : undefined;
    },
    async releaseClaim({ dbPath, worktreePath, cwd, jobId, now }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "releaseClaim", dbPath, worktreePath, cwd, jobId, now,
      });
      return outcome?.ok === true;
    },
    async claimRetained({ dbPath, cwd, worktreePath, jobId, dryRun, now, nowMs, aliveJobIds, probedOwner, probedStatus, pathExists }) {
      const outcome = await runNativeRegistry(runNativeCore, {
        operation: "claimRetained", dbPath, cwd, worktreePath, jobId, dryRun, now, nowMs, aliveJobIds,
        probedOwner, probedStatus, pathExists,
      });
      if (!outcome || typeof outcome.ok !== "boolean") return undefined;
      return outcome;
    },
  };
}
