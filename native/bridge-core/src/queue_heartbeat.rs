//! One instance, job and pipeline heartbeat transaction per SQLite database.

use std::path::PathBuf;

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::{
    queue_lease_sql::{QueueLease, reacquire, renew},
    queue_transaction::apply,
};

/// A sampled host heartbeat with the generations and revisions it owns.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueHeartbeatRequest {
    database: PathBuf,
    attempt_id: String,
    instance_id: String,
    process_id: i64,
    heartbeat_at: String,
    expires_at: String,
    purge_before: String,
    sqlite_queue: bool,
    jobs: Vec<Job>,
    pipelines: Vec<Pipeline>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    generation: String,
    revision: i64,
    can_reacquire: bool,
    wait_info: Option<String>,
}

#[derive(Deserialize)]
struct Pipeline {
    id: String,
    generation: String,
}

/// Outcome stored in the queue operation receipt.
#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QueueHeartbeat {
    /// The batch committed atomically, including its acknowledgement.
    Committed {
        /// The pre-execution jobs whose lapsed leases were re-taken.
        reacquired: Vec<String>,
    },
    /// No batch writes took place under this authorization.
    Unavailable,
}

/// Renew a batch of leases without shortening a later heartbeat.
///
/// # Errors
/// Returns an error if an SQLite write, clock check or acknowledgement fails.
pub fn heartbeat_queue(
    request: QueueHeartbeatRequest,
) -> Result<QueueHeartbeat, Box<dyn std::error::Error>> {
    apply(
        &request.database,
        &request.attempt_id,
        QueueHeartbeat::Unavailable,
        |db| Ok(write_batch(db, &request)?),
    )
}

fn write_batch(db: &Connection, req: &QueueHeartbeatRequest) -> rusqlite::Result<QueueHeartbeat> {
    db.execute(
        "INSERT INTO bridge_instances (instance_id, process_id, started_at, heartbeat_at, lease_expires_at)
         VALUES (?1, ?2, ?3, ?3, ?4)
         ON CONFLICT(instance_id) DO UPDATE SET
           process_id = excluded.process_id, heartbeat_at = excluded.heartbeat_at,
           lease_expires_at = excluded.lease_expires_at
         WHERE bridge_instances.heartbeat_at IS NULL OR bridge_instances.heartbeat_at <= excluded.heartbeat_at",
        params![req.instance_id, req.process_id, req.heartbeat_at, req.expires_at],
    )?;
    let mut reacquired = Vec::new();
    if !req.sqlite_queue {
        return Ok(QueueHeartbeat::Committed { reacquired });
    }

    db.execute(
        "DELETE FROM bridge_instances WHERE lease_expires_at < ?1",
        [&req.purge_before],
    )?;
    for job in &req.jobs {
        let lease = QueueLease {
            heartbeat_at: &req.heartbeat_at,
            expires_at: &req.expires_at,
            job_id: &job.id,
            instance_id: &req.instance_id,
            generation: &job.generation,
        };
        if !renew(db, &lease, job.wait_info.as_deref())?
            && job.can_reacquire
            && reacquire(db, &lease, job.revision)?
        {
            reacquired.push(job.id.clone());
        }
    }
    let mut renew_pipeline = db.prepare(
        "UPDATE opencode_pipelines SET owner_heartbeat_at = ?1, owner_lease_expires_at = ?2
         WHERE pipeline_id = ?3 AND owner_instance_id = ?4 AND owner_generation = ?5
           AND (owner_heartbeat_at IS NULL OR owner_heartbeat_at <= ?1)
           AND status NOT IN ('completed', 'failed', 'cancelled')",
    )?;
    for pipeline in &req.pipelines {
        renew_pipeline.execute(params![
            req.heartbeat_at,
            req.expires_at,
            pipeline.id,
            req.instance_id,
            pipeline.generation,
        ])?;
    }
    Ok(QueueHeartbeat::Committed { reacquired })
}
