// Optional native direct-run audit start/finish/prune transactions.
async function runAudit(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--direct-run-audit-v1", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createDirectRunAuditNative({ runNativeCore = null } = {}) {
  return {
    async start({ dbPath, record, maxRows, retentionCutoffIso, now, orphanRunIds }) {
      return runAudit(runNativeCore, {
        operation: "start", dbPath, record, maxRows, retentionCutoffIso, now, orphanRunIds,
      });
    },
    async finish({ dbPath, record }) {
      return runAudit(runNativeCore, { operation: "finish", dbPath, record });
    },
    async prune({ dbPath, maxRows, retentionCutoffIso, now, orphanRunIds }) {
      return runAudit(runNativeCore, {
        operation: "prune", dbPath, maxRows, retentionCutoffIso, now, orphanRunIds,
      });
    },
  };
}
