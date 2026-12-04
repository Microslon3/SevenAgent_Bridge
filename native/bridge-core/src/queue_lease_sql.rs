//! Shared SQLite predicates for queue watchdog and batch lease renewal.

use rusqlite::{Connection, params};

pub(crate) struct QueueLease<'a> {
    pub(crate) heartbeat_at: &'a str,
    pub(crate) expires_at: &'a str,
    pub(crate) job_id: &'a str,
    pub(crate) instance_id: &'a str,
    pub(crate) generation: &'a str,
}

pub(crate) fn renew(
    db: &Connection,
    lease: &QueueLease<'_>,
    wait_info: Option<&str>,
) -> rusqlite::Result<bool> {
    let changed = db.prepare_cached(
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
    )?.execute(params![
        lease.heartbeat_at, lease.expires_at, wait_info, lease.job_id, lease.instance_id, lease.generation,
    ])?;
    Ok(changed == 1)
}

pub(crate) fn reacquire(
    db: &Connection,
    lease: &QueueLease<'_>,
    revision: i64,
) -> rusqlite::Result<bool> {
    let changed = db.prepare_cached(
        "UPDATE opencode_jobs
         SET heartbeat_at = ?1, lease_expires_at = ?2, updated_at = ?1, revision = revision + 1
         WHERE job_id = ?3 AND owner_instance_id = ?4 AND owner_generation = ?5 AND owner_generation <> ''
           AND revision = ?6 AND (heartbeat_at IS NULL OR heartbeat_at <= ?1)
           AND status IN ('held', 'pending', 'planned', 'blocked', 'running', 'validating', 'reviewing', 'testing')
           AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')",
    )?.execute(params![
        lease.heartbeat_at, lease.expires_at, lease.job_id, lease.instance_id, lease.generation, revision,
    ])?;
    Ok(changed == 1)
}
