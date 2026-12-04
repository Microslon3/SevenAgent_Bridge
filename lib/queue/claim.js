// Claim one durable queue record before starting a worker.
import { randomBytes } from "node:crypto";
import { runNativeQueueOwnership } from "./native-ownership.js";

export function createQueueClaimRuntime({
  BRIDGE_INSTANCE_ID, CONFIG, closeDb, effectiveQueueMode, openLockDb, queueRecordDurableSummary, runNativeCore,
}) {
  return async function claimQueueRecord(record) {
    const heartbeatAt = new Date().toISOString();
    const runningState = {
      status: "running",
      startedAt: record.startedAt || new Date().toISOString(),
      ownerInstanceId: BRIDGE_INSTANCE_ID,
      ownerProcessId: process.pid,
      ownerGeneration: record.ownerGeneration || randomBytes(12).toString("hex"),
      heartbeatAt,
      leaseExpiresAt: new Date(Date.now() + CONFIG.queueLeaseMs).toISOString(),
      errorType: "",
      errorReason: "",
      revision: Number(record.revision || 0) + 1,
    };
    if (effectiveQueueMode() !== "sqlite") {
      Object.assign(record, runningState);
      return { ok: true };
    }
    const db = await openLockDb(record.cwd);
    try {
      if (runNativeCore) {
        const generation = record.ownerGeneration || "";
        const reply = await runNativeQueueOwnership(db, runNativeCore, {
          kind: "claim", jobId: record.jobId, instanceId: BRIDGE_INSTANCE_ID, generation,
          revision: Number(record.revision || 0), processId: process.pid,
          heartbeatAt, expiresAt: runningState.leaseExpiresAt, startedAt: runningState.startedAt,
          summary: JSON.stringify(queueRecordDurableSummary({ ...record, ...runningState })),
        });
        if (reply?.status === "claimed") {
          // A heartbeat or cancellation can commit between the native write and the reply.
          const current = db.prepare(`SELECT status, revision, owner_instance_id, owner_generation,
            owner_process_id, started_at, heartbeat_at, lease_expires_at, cancellation_requested_at
            FROM opencode_jobs WHERE job_id = ?`).get(record.jobId);
          if (current?.status === "running"
            && current.owner_instance_id === BRIDGE_INSTANCE_ID && current.owner_generation === generation
            && (record.ownerGeneration || "") === generation && current.owner_process_id === process.pid
            && current.started_at === runningState.startedAt && Date.parse(current.lease_expires_at) > Date.now()) {
            Object.assign(record, runningState, {
              heartbeatAt: current.heartbeat_at, leaseExpiresAt: current.lease_expires_at, revision: current.revision,
            });
            if (current.cancellation_requested_at) {
              // The claimed worker commits cancellation before it runs a payload.
              record.cancellationRequested = true;
              record.cancellationRequestedAt = current.cancellation_requested_at;
            }
            return { ok: true };
          }
          return refuseClaim(record, current?.status || "missing", current?.cancellation_requested_at);
        }
        if (reply?.status === "parent_cancelled") {
          return finishParentCancellation(record, reply.cancelledAt, reply.revision, reply.parentId, reply.parentStatus);
        }
        if (reply?.status === "refused") return refuseClaim(record, reply.rowStatus, reply.cancelledAt);
      }
      db.exec("BEGIN IMMEDIATE");
      const row = db.prepare(`
        SELECT status, revision, owner_instance_id, owner_generation, lease_expires_at, cancellation_requested_at
        FROM opencode_jobs WHERE job_id = ?
      `).get(record.jobId);
      const parent = db.prepare(`
        SELECT pipeline.pipeline_id, pipeline.status, pipeline.batch_state
        FROM opencode_pipeline_children AS relation
        JOIN opencode_pipelines AS pipeline ON pipeline.pipeline_id = relation.pipeline_id
        WHERE relation.job_id = ?
      `).get(record.jobId);
      const parentAllowsClaim = !parent
        || (parent.status === "running" && parent.batch_state === "released");
      if (row && parent && parent.batch_state === "released" && parent.status !== "running"
        && ["pending", "planned", "blocked"].includes(row.status)) {
        const cancelledAt = new Date().toISOString();
        const cancelled = db.prepare(`
          UPDATE opencode_jobs
          SET status = 'cancelled', finished_at = ?, cancellation_requested_at = ?, updated_at = ?,
              heartbeat_at = '', lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
              record_json = json_set(
                CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                '$.status', 'cancelled', '$.finishedAt', ?, '$.cancellationRequested', 1,
                '$.cancellationRequestedAt', ?, '$.errorType', 'agent_cancelled'
              ),
              revision = revision + 1
          WHERE job_id = ? AND status = ? AND revision = ?
            AND owner_instance_id = ? AND owner_generation = ?
        `).run(
          cancelledAt,
          cancelledAt,
          cancelledAt,
          cancelledAt,
          cancelledAt,
          record.jobId,
          row.status,
          Number(row.revision || 0),
          row.owner_instance_id || "",
          row.owner_generation || ""
        );
        if (Number(cancelled.changes || 0) === 1) {
          db.exec("COMMIT");
          return finishParentCancellation(record, cancelledAt, Number(row.revision || 0) + 1, parent.pipeline_id, parent.status);
        }
        db.exec("ROLLBACK");
        return { ok: false, status: "claim_lost" };
      }
      const claimable = row
        && ["pending", "planned", "blocked"].includes(row.status)
        && parentAllowsClaim
        && row.owner_instance_id === BRIDGE_INSTANCE_ID
        && String(row.owner_generation || "") === String(record.ownerGeneration || "")
        && Number(row.revision || 0) === Number(record.revision || 0)
        && Date.parse(row.lease_expires_at || "") > Date.parse(heartbeatAt)
        && !row.cancellation_requested_at;
      if (!claimable) {
        db.exec("ROLLBACK");
        return refuseClaim(record, row?.status || "missing", row?.cancellation_requested_at);
      }
      const snapshot = JSON.stringify(queueRecordDurableSummary({ ...record, ...runningState }));
      const changed = db.prepare(`
        UPDATE opencode_jobs
        SET status = 'running', started_at = ?, updated_at = ?, heartbeat_at = ?, lease_expires_at = ?,
            owner_process_id = ?, record_json = ?, revision = revision + 1
        WHERE job_id = ? AND status = ? AND revision = ? AND owner_instance_id = ? AND owner_generation = ?
          AND lease_expires_at > ?
          AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
          AND EXISTS (
            SELECT 1 FROM bridge_instances
            WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > ?
          )
      `).run(
        runningState.startedAt,
        heartbeatAt,
        heartbeatAt,
        runningState.leaseExpiresAt,
        process.pid,
        snapshot,
        record.jobId,
        row.status,
        Number(record.revision || 0),
        BRIDGE_INSTANCE_ID,
        record.ownerGeneration || "",
        heartbeatAt,
        heartbeatAt
      );
      if (Number(changed.changes || 0) !== 1) {
        db.exec("ROLLBACK");
        return { ok: false, status: "claim_lost" };
      }
      db.exec("COMMIT");
      Object.assign(record, runningState);
      return { ok: true };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* Preserve original claim error. */ }
      throw error;
    } finally {
      closeDb(db);
    }
  };
}

function finishParentCancellation(record, cancelledAt, revision, parentId, parentStatus) {
  Object.assign(record, {
    status: "cancelled", finishedAt: cancelledAt, cancellationRequested: true,
    cancellationRequestedAt: cancelledAt, errorType: "agent_cancelled",
    errorReason: `Parent pipeline ${parentId} is already ${parentStatus}.`,
    heartbeatAt: "", leaseExpiresAt: "", revision,
  });
  return { ok: false, status: "cancelled", parentStatus };
}

function refuseClaim(record, status, cancelledAt) {
  if (status === "cancelled" || cancelledAt) {
    Object.assign(record, {
      status: "cancelled", cancellationRequested: true,
      cancellationRequestedAt: cancelledAt || record.cancellationRequestedAt || new Date().toISOString(),
      finishedAt: record.finishedAt || new Date().toISOString(),
      errorType: "agent_cancelled", errorReason: "Cancellation won the durable claim race before execution.",
    });
  }
  return { ok: false, status };
}
