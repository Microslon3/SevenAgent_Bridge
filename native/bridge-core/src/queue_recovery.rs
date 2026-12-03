//! Commit orphaned job recovery with pipeline propagation and ordinary lock release.

use std::path::PathBuf;

use rusqlite::{Connection, named_params, params};
use serde::{Deserialize, Serialize};

use crate::{lock_snapshot::MAX_SAFE_INTEGER, queue_transaction::apply};

/// Prepared recovery changes, with their observed durable ownership fields.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueRecoveryRequest {
    database: PathBuf,
    attempt_id: String,
    instance_id: String,
    finished_at: String,
    now: i64,
    changes: Vec<JobChange>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobChange {
    id: String,
    status: String,
    revision: i64,
    generation: Option<String>,
    instance: Option<String>,
    heartbeat: Option<String>,
    lease: Option<String>,
    unsealed: bool,
    terminal_status: String,
    was_active: bool,
    lock_id: String,
    record_json: String,
}

/// Recovery result stored in the durable queue receipt.
#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum QueueRecovery {
    /// The batch committed, including changes to affected pipelines and locks.
    #[serde(rename_all = "camelCase")]
    Committed {
        /// Jobs transitioned by this batch.
        reconciled: Vec<String>,
        /// The locks removed while recovering these jobs.
        lock_releases: Vec<LockRelease>,
    },
    /// No recovery writes were committed under this authorization.
    Unavailable,
}

/// Ordinary paths released for a recovered writer.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRelease {
    job_id: String,
    lock_id: String,
    paths: usize,
}

/// Apply recovery changes and write a replayable receipt in the same transaction.
///
/// # Errors
/// Returns an error if the database or receipt cannot be updated.
pub fn recover_queue(
    request: QueueRecoveryRequest,
) -> Result<QueueRecovery, Box<dyn std::error::Error>> {
    apply(
        &request.database,
        &request.attempt_id,
        QueueRecovery::Unavailable,
        |db| Ok(write_recovery(db, &request)?),
    )
}

fn write_recovery(db: &Connection, req: &QueueRecoveryRequest) -> rusqlite::Result<QueueRecovery> {
    let mut reconciled = Vec::new();
    let mut lock_releases = Vec::new();
    let mut update = db.prepare(
        "UPDATE opencode_jobs
         SET status = :terminal, finished_at = :at, updated_at = :at, heartbeat_at = '',
             lease_expires_at = '', record_json = :record, revision = revision + 1
         WHERE job_id = :id AND status = :status AND revision = :revision
           AND owner_generation IS :generation AND owner_instance_id IS :owner
           AND heartbeat_at IS :heartbeat AND lease_expires_at IS :lease
           AND (result_encrypted IS NULL OR result_encrypted = '') = :unsealed
           AND (lease_expires_at IS NULL OR lease_expires_at = ''
                OR julianday(lease_expires_at) IS NULL OR lease_expires_at <= :at)
           AND (owner_instance_id = :instance OR NOT EXISTS (
               SELECT 1 FROM bridge_instances
               WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > :at
           ))",
    )?;
    for change in &req.changes {
        let changed = update.execute(named_params! {
            ":terminal": change.terminal_status, ":at": req.finished_at,
            ":record": change.record_json, ":id": change.id, ":status": change.status,
            ":revision": change.revision, ":generation": change.generation, ":owner": change.instance,
            ":heartbeat": change.heartbeat, ":lease": change.lease, ":instance": req.instance_id,
            ":unsealed": change.unsealed,
        })?;
        if changed == 0 {
            continue;
        }
        crate::queue_recovery_pipeline::propagate(db, &change.id, &req.finished_at)?;
        reconciled.push(change.id.clone());
        if change.was_active {
            release_locks(db, change, req.now, &mut lock_releases)?;
        }
    }
    Ok(QueueRecovery::Committed {
        reconciled,
        lock_releases,
    })
}

fn release_locks(
    db: &Connection,
    change: &JobChange,
    now: i64,
    releases: &mut Vec<LockRelease>,
) -> rusqlite::Result<()> {
    let has_associations: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_job_locks')",
        [],
        |row| row.get(0),
    )?;
    let mut ids = Vec::new();
    if !change.lock_id.is_empty() {
        ids.push(change.lock_id.clone());
    }
    if has_associations {
        let mut associated = db.prepare(
            "SELECT lock_id FROM queue_job_locks WHERE job_id = ?1 AND owner_generation = ?2",
        )?;
        for id in associated.query_map(
            params![change.id, change.generation.as_deref().unwrap_or("")],
            |row| row.get::<_, String>(0),
        )? {
            let id = id?;
            if change.lock_id.is_empty() || id != change.lock_id {
                ids.push(id);
            }
        }
    }
    for id in &ids {
        let paths = db.execute(
            "DELETE FROM locks WHERE run_id = ?1 AND expires_at <> ?2",
            params![id, MAX_SAFE_INTEGER],
        )?;
        if paths > 0 {
            db.execute(
                "UPDATE runs SET status = 'expired', finished_at = ?1
                 WHERE run_id = ?2 AND status = 'running'
                   AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = runs.run_id)",
                params![now, id],
            )?;
            releases.push(LockRelease {
                job_id: change.id.clone(),
                lock_id: id.clone(),
                paths,
            });
        }
        if has_associations {
            db.execute(
                "DELETE FROM queue_job_locks WHERE lock_id = ?1
                   AND NOT EXISTS (SELECT 1 FROM locks WHERE run_id = ?1)",
                [id],
            )?;
        }
    }
    Ok(())
}
