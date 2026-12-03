//! Durable operation acknowledgements for queue claims and watchdog renewal.

use std::{
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::lock_snapshot::{MAX_SAFE_INTEGER, open_registry};

/// One versioned queue transition requested on the caller's validated SQLite database.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueOwnershipRequest {
    database: PathBuf,
    attempt_id: String,
    job_id: String,
    instance_id: String,
    generation: String,
    heartbeat_at: String,
    expires_at: String,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Operation {
    Claim {
        revision: i64,
        process_id: i64,
        started_at: String,
        summary: String,
    },
    Renew {
        wait_info: Option<String>,
    },
}

/// The result written to the acknowledgement table alongside the state change.
#[derive(Deserialize, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum QueueOwnership {
    /// The caller claimed a job from a schedulable state.
    Claimed,
    /// The job's parent left its running state after release.
    ParentCancelled {
        /// Durable cancellation timestamp.
        cancelled_at: String,
        /// Resulting job revision.
        revision: i64,
        /// ID of the parent pipeline.
        parent_id: String,
        /// Status observed on the parent pipeline.
        parent_status: String,
    },
    /// The row could not be claimed with the supplied fencing data.
    Refused {
        /// Status to return to the scheduler.
        row_status: String,
        /// Cancellation marker observed on the job.
        cancelled_at: String,
    },
    /// The watchdog lease was renewed.
    Renewed,
    /// The job or process lease failed the renewal predicate.
    NotRenewed,
    /// No writes were allowed with this authorization or input.
    Unavailable,
}

/// Execute one queue operation and persist the outcome on the same transaction.
///
/// # Errors
/// An invalid database, unavailable system clock or failed SQL operation prevents confirmation.
pub fn apply_queue_ownership(
    request: QueueOwnershipRequest,
) -> Result<QueueOwnership, Box<dyn std::error::Error>> {
    let mut db = open_registry(&request.database, i64::try_from(now_ms()?)?)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let ticket = tx
        .query_row(
            "SELECT deadline_ms, result_json FROM queue_native_operations WHERE attempt_id = ?1",
            [&request.attempt_id],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((deadline, existing)) = ticket else {
        return Ok(QueueOwnership::Unavailable);
    };
    if let Some(existing) = existing {
        return Ok(serde_json::from_str(&existing)?);
    }
    if now_ms()? >= deadline {
        return Ok(QueueOwnership::Unavailable);
    }
    let outcome = match &request.operation {
        Operation::Claim {
            revision,
            process_id,
            started_at,
            summary,
        } => claim(&tx, &request, *revision, *process_id, started_at, summary)?,
        Operation::Renew { wait_info } => renew(&tx, &request, wait_info.as_deref())?,
    };
    if now_ms()? >= deadline {
        return Ok(QueueOwnership::Unavailable);
    }
    tx.execute(
        "UPDATE queue_native_operations SET result_json = ?1 WHERE attempt_id = ?2",
        params![serde_json::to_string(&outcome)?, request.attempt_id],
    )?;
    tx.commit()?;
    Ok(outcome)
}

fn now_ms() -> Result<u64, Box<dyn std::error::Error>> {
    Ok(u64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}

#[derive(Default)]
struct JobRow {
    status: String,
    revision: i64,
    instance: String,
    generation: String,
    expires_at: String,
    cancelled_at: String,
    canonical_expiry: bool,
}

fn claim(
    db: &Connection,
    req: &QueueOwnershipRequest,
    revision: i64,
    process_id: i64,
    started_at: &str,
    summary: &str,
) -> rusqlite::Result<QueueOwnership> {
    let row = db
        .query_row(
            "SELECT status, COALESCE(revision,0), COALESCE(owner_instance_id,''),
                COALESCE(owner_generation,''), COALESCE(lease_expires_at,''),
                COALESCE(cancellation_requested_at,''),
                COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',lease_expires_at) = lease_expires_at,0)
         FROM opencode_jobs WHERE job_id = ?1",
            [&req.job_id],
            |r| {
                Ok(JobRow {
                    status: r.get(0)?,
                    revision: r.get(1)?,
                    instance: r.get(2)?,
                    generation: r.get(3)?,
                    expires_at: r.get(4)?,
                    cancelled_at: r.get(5)?,
                    canonical_expiry: r.get(6)?,
                })
            },
        )
        .optional()?
        .unwrap_or_default();
    let parent = db
        .query_row(
            "SELECT p.pipeline_id, p.status, p.batch_state
         FROM opencode_pipeline_children AS child
         JOIN opencode_pipelines AS p ON p.pipeline_id = child.pipeline_id
         WHERE child.job_id = ?1",
            [&req.job_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    if !(0..MAX_SAFE_INTEGER).contains(&row.revision) {
        return Ok(QueueOwnership::Unavailable);
    }
    let schedulable = matches!(row.status.as_str(), "pending" | "planned" | "blocked");
    if let Some((parent_id, parent_status, state)) = &parent
        && schedulable
        && state == "released"
        && parent_status != "running"
    {
        return cancel_orphan(db, req, &row, parent_id, parent_status);
    }
    let parent_allows =
        parent.is_none_or(|(_, status, state)| status == "running" && state == "released");
    if !schedulable
        || !parent_allows
        || row.instance != req.instance_id
        || row.generation != req.generation
        || row.revision != revision
        || !row.cancelled_at.is_empty()
    {
        return Ok(QueueOwnership::Refused {
            row_status: if row.status.is_empty() {
                "missing".into()
            } else {
                row.status
            },
            cancelled_at: row.cancelled_at,
        });
    }
    if !row.canonical_expiry {
        return Ok(QueueOwnership::Unavailable);
    }
    if row.expires_at <= req.heartbeat_at {
        return Ok(QueueOwnership::Refused {
            row_status: row.status,
            cancelled_at: row.cancelled_at,
        });
    }
    let changed = db.execute(
        "UPDATE opencode_jobs
         SET status = 'running', started_at = ?1, updated_at = ?2, heartbeat_at = ?2,
             lease_expires_at = ?3, owner_process_id = ?4, record_json = ?5, revision = revision + 1
         WHERE job_id = ?6 AND status = ?7 AND revision = ?8 AND owner_instance_id = ?9 AND owner_generation = ?10
           AND lease_expires_at > ?2
           AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
           AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
           AND EXISTS (SELECT 1 FROM bridge_instances
                        WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > ?2
                          AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        params![started_at, req.heartbeat_at, req.expires_at, process_id, summary, req.job_id,
                row.status, revision, req.instance_id, req.generation],
    )?;
    if changed == 1 {
        Ok(QueueOwnership::Claimed)
    } else {
        Ok(QueueOwnership::Refused {
            row_status: "claim_lost".into(),
            cancelled_at: String::new(),
        })
    }
}

fn cancel_orphan(
    db: &Connection,
    req: &QueueOwnershipRequest,
    row: &JobRow,
    parent_id: &str,
    parent_status: &str,
) -> rusqlite::Result<QueueOwnership> {
    let cancelled_at: String =
        db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })?;
    let changed = db.execute(
        "UPDATE opencode_jobs
         SET status = 'cancelled', finished_at = ?1, cancellation_requested_at = ?1, updated_at = ?1,
             heartbeat_at = '', lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
             record_json = json_set(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                 '$.status', 'cancelled', '$.finishedAt', ?1, '$.cancellationRequested', 1,
                 '$.cancellationRequestedAt', ?1, '$.errorType', 'agent_cancelled'),
             revision = revision + 1
         WHERE job_id = ?2 AND status = ?3 AND revision = ?4 AND owner_instance_id = ?5 AND owner_generation = ?6",
        params![cancelled_at, req.job_id, row.status, row.revision, row.instance, row.generation],
    )?;
    if changed == 0 {
        return Ok(QueueOwnership::Refused {
            row_status: "claim_lost".into(),
            cancelled_at: String::new(),
        });
    }
    Ok(QueueOwnership::ParentCancelled {
        cancelled_at,
        revision: row.revision + 1,
        parent_id: parent_id.into(),
        parent_status: parent_status.into(),
    })
}

fn renew(
    db: &Connection,
    req: &QueueOwnershipRequest,
    wait_info: Option<&str>,
) -> rusqlite::Result<QueueOwnership> {
    let changed = db.execute(
        "UPDATE opencode_jobs
         SET heartbeat_at = ?1, lease_expires_at = ?2, updated_at = ?1, revision = revision + 1,
             record_json = CASE WHEN ?3 IS NOT NULL AND json_valid(record_json)
                 THEN json_set(record_json, '$.providerWaitInfo', json(?3)) ELSE record_json END
         WHERE job_id = ?4 AND owner_instance_id = ?5 AND owner_generation = ?6
           AND lease_expires_at > ?1 AND (heartbeat_at IS NULL OR heartbeat_at <= ?1)
           AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
           AND status IN ('held', 'pending', 'planned', 'blocked', 'running', 'validating', 'reviewing', 'testing')
           AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
           AND EXISTS (SELECT 1 FROM bridge_instances
                        WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > ?1
                          AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        params![req.heartbeat_at, req.expires_at, wait_info, req.job_id, req.instance_id, req.generation],
    )?;
    if changed == 1 {
        Ok(QueueOwnership::Renewed)
    } else {
        Ok(QueueOwnership::NotRenewed)
    }
}
