// Optional native revision-CAS transactions for terminal queue rows.
async function runNativeRequeue(runNativeCore, request) {
  if (typeof runNativeCore !== "function" || !request.dbPath) return undefined;
  const outcome = await runNativeCore("--queue-requeue-v2", JSON.stringify(request));
  if (outcome === null || outcome === undefined) return undefined;
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createQueueRequeueNative({ runNativeCore = null } = {}) {
  return {
    async markQueueJobRequeued({ dbPath, jobId, newJobId, now = new Date().toISOString(), terminalStatuses = [] }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "markRequeued", dbPath, jobId, newJobId, now, terminalStatuses,
      });
      return outcome && typeof outcome.marked === "boolean" ? outcome : undefined;
    },

    async patchTerminalQueueSummary({ dbPath, jobId, fields = {}, predicate, now = new Date().toISOString(), terminalStatuses = [] }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "patchTerminal", dbPath, jobId, fields, predicate, now, terminalStatuses,
      });
      return outcome && typeof outcome.patched === "boolean" ? outcome : undefined;
    },

    async readTerminal({ dbPath, jobId, terminalStatuses = [] }) {
      const outcome = await runNativeRequeue(runNativeCore, { operation: "readTerminal", dbPath, jobId, terminalStatuses });
      return outcome && typeof outcome.found === "boolean" ? outcome : undefined;
    },

    async admitQueueRecord({ dbPath, record, requestFingerprint, updatedAt = new Date().toISOString(), maxBytes }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "admit", dbPath, record, requestFingerprint, updatedAt, maxBytes,
      });
      if (!outcome || typeof outcome.outcome !== "string") return undefined;
      if (outcome.outcome === "inserted" && (typeof outcome.status !== "string" || !Number.isInteger(outcome.revision))) return undefined;
      if (["deduplicated", "idempotencyConflict"].includes(outcome.outcome) && typeof outcome.jobId !== "string") return undefined;
      if (outcome.outcome === "capacity"
        && (typeof outcome.errorType !== "string" || typeof outcome.error !== "string"
          || !Number.isFinite(outcome.usedBytes) || !Number.isFinite(outcome.projectedBytes))) return undefined;
      return outcome;
    },

    async prepareQueueUpdate({ dbPath, jobId, attemptedRevision, ownerGeneration, bridgeInstanceId }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "prepareUpdate", dbPath, jobId, attemptedRevision, ownerGeneration, bridgeInstanceId,
      });
      if (!outcome || !["ready", "notPersisted", "missing"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome !== "missing" && (!outcome.current || typeof outcome.current !== "object")) return undefined;
      if (outcome.outcome === "ready" && typeof outcome.heartbeatOnly !== "boolean") return undefined;
      return outcome;
    },

    async commitQueueUpdate({ dbPath, jobId, expectedStatus, expectedRevision, ownerGeneration,
      bridgeInstanceId, updateAt = new Date().toISOString(), record }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "commitUpdate", dbPath, jobId, expectedStatus, expectedRevision, ownerGeneration,
        bridgeInstanceId, updateAt, record,
      });
      if (!outcome || !["updated", "lost"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome === "lost" && !Object.hasOwn(outcome, "current")) return undefined;
      return outcome;
    },

    async prepareQueueTerminal({ dbPath, jobId, attemptedRevision, ownerGeneration, bridgeInstanceId }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "prepareTerminal", dbPath, jobId, attemptedRevision, ownerGeneration, bridgeInstanceId,
      });
      if (!outcome || !["ready", "missing"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome === "ready"
        && (!outcome.current || !Number.isInteger(outcome.attemptedRevision) || typeof outcome.heartbeatOnly !== "boolean")) {
        return undefined;
      }
      return outcome;
    },

    async commitQueueTerminal({ dbPath, jobId, attemptedRevision, observedRevision, attemptedOwnerGeneration,
      bridgeInstanceId, deferCancellationEnvelope, hasCancellationEnvelope,
      updateAt = new Date().toISOString(), preExec, active, cancelled,
      resultEncrypted = null, cancellationResultEncrypted = null }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "commitTerminal", dbPath, jobId, attemptedRevision, observedRevision, attemptedOwnerGeneration,
        bridgeInstanceId, deferCancellationEnvelope, hasCancellationEnvelope, updateAt,
        preExec, active, cancelled, resultEncrypted, cancellationResultEncrypted,
      });
      // On a changed revision, the caller rebuilds the summary inside the Node transaction.
      if (!outcome || !["updated", "lost", "needsCancellationEnvelope"].includes(outcome.outcome)) return undefined;
      if (outcome.outcome === "updated"
        && (typeof outcome.status !== "string" || typeof outcome.cancellationWon !== "boolean"
          || !["preExec", "active", "cancelled"].includes(outcome.branch))) return undefined;
      if (outcome.outcome === "lost" && !Object.hasOwn(outcome, "current")) return undefined;
      return outcome;
    },

    async activatePipelineBatch({ dbPath, bridgeInstanceId, pipelineId, expectedRevision,
      ownerGeneration, maxBytes, incomingBytes, commitAt = new Date().toISOString(),
      commitLeaseExpiresAt, candidate, children }) {
      const outcome = await runNativeRequeue(runNativeCore, {
        operation: "activatePipelineBatch", dbPath, bridgeInstanceId, pipelineId, expectedRevision,
        ownerGeneration, maxBytes, incomingBytes, commitAt, commitLeaseExpiresAt, candidate, children,
      });
      if (!outcome || typeof outcome.ok !== "boolean") return undefined;
      if (outcome.ok && (!Array.isArray(outcome.queueJobIds) || outcome.queueJobIds.length !== children.length
        || outcome.queueJobIds.some((jobId, index) => jobId !== children[index].jobId))) return undefined;
      return outcome;
    },
  };
}
