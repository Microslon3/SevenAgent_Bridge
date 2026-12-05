use super::DiscoveredWorktree;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;

pub(super) fn unavailable(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "worktree_registry_unavailable", "error": error.to_string() })
}

fn open_db(path: &str) -> rusqlite::Result<Connection> {
    let db = crate::state_database::open_existing(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    db.pragma_update(None, "synchronous", "FULL")?;
    db.pragma_update(None, "secure_delete", "ON")?;
    let journal_mode: String = db.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        let _: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    }
    Ok(db)
}

pub(super) fn status(db_path: &str, worktree_path: &str, cwd: &str) -> rusqlite::Result<String> {
    let db = open_db(db_path)?;
    Ok(db
        .query_row(
            "SELECT status FROM worktree_artifacts WHERE worktree_path = ?1 AND cwd = ?2",
            params![worktree_path, cwd],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default())
}

pub(super) fn reconcile(
    db_path: &str,
    cwd: &str,
    now: &str,
    discovered: &[DiscoveredWorktree],
    present: &HashMap<String, bool>,
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for item in discovered {
        tx.execute(
            "INSERT INTO worktree_artifacts
             (worktree_path, cwd, branch, job_id, status, measured_bytes, created_at, updated_at, cleaned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, NULL)
             ON CONFLICT(worktree_path) DO UPDATE SET
               cwd = excluded.cwd, job_id = excluded.job_id, status = excluded.status,
               measured_bytes = excluded.measured_bytes, updated_at = excluded.updated_at, cleaned_at = NULL
             WHERE worktree_artifacts.status IN ('cleaned', 'cleaned_branch_retained')",
            params![
                item.path,
                cwd,
                item.branch,
                item.job_id,
                item.status,
                item.measured_bytes,
                now
            ],
        )?;
    }
    let active = {
        let mut statement = tx.prepare(
            "SELECT worktree_path FROM worktree_artifacts
             WHERE cwd = ?1 AND status IN ('creating', 'retained', 'cleanup_failed', 'in_use', 'cleanup_pending')",
        )?;
        statement
            .query_map([cwd], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut marked = 0;
    for path in active {
        if present.get(&path).copied().unwrap_or(false) {
            continue;
        }
        marked += tx.execute(
            "UPDATE worktree_artifacts
             SET status = 'cleaned', cleaned_at = ?1, updated_at = ?1
             WHERE worktree_path = ?2 AND cwd = ?3 AND status <> 'cleanup_pending'",
            params![now, path, cwd],
        )?;
    }
    tx.commit()?;
    Ok(json!({ "ok": true, "discovered": discovered.len(), "markedMissing": marked }))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn reserve(
    db_path: &str,
    cwd: &str,
    worktree_path: &str,
    branch: &str,
    job_id: &str,
    now: &str,
    max_count: i64,
    max_bytes: i64,
    retained_statuses: &[String],
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let placeholders = std::iter::repeat_n("?", retained_statuses.len())
        .collect::<Vec<_>>()
        .join(", ");
    let query = format!(
        "SELECT COUNT(*), COALESCE(SUM(measured_bytes), 0) FROM worktree_artifacts
         WHERE cwd = ? AND status IN ({placeholders})"
    );
    let mut values: Vec<String> = vec![cwd.to_owned()];
    values.extend(retained_statuses.iter().cloned());
    let (count, bytes): (i64, i64) =
        tx.query_row(&query, params_from_iter(values.iter()), |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
    if count >= max_count || bytes >= max_bytes {
        tx.rollback()?;
        return Ok(json!({
            "ok": false,
            "errorType": "worktree_capacity_exceeded",
            "error": "Retained worktree recovery evidence reached its configured count or measured-byte capacity.",
        }));
    }
    let inserted = tx.execute(
        "INSERT INTO worktree_artifacts
         (worktree_path, cwd, branch, job_id, status, measured_bytes, created_at, updated_at, cleaned_at)
         VALUES (?1, ?2, ?3, ?4, 'creating', 0, ?5, ?5, NULL)
         ON CONFLICT(worktree_path) DO UPDATE SET
           cwd = excluded.cwd, branch = excluded.branch, job_id = excluded.job_id,
           status = 'creating', measured_bytes = 0, created_at = excluded.created_at,
           updated_at = excluded.updated_at, cleaned_at = NULL
         WHERE worktree_artifacts.status IN ('cleaned', 'cleaned_branch_retained')",
        params![worktree_path, cwd, branch, job_id, now],
    )?;
    if inserted != 1 {
        tx.rollback()?;
        return Ok(json!({
            "ok": false,
            "errorType": "worktree_identity_conflict",
            "error": "The generated worktree path already has durable artifact ownership.",
        }));
    }
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

pub(super) fn mark_state(
    db_path: &str,
    worktree_path: &str,
    cwd: &str,
    status: &str,
    measured_bytes: Option<i64>,
    now: &str,
) -> rusqlite::Result<()> {
    let db = open_db(db_path)?;
    db.execute(
        "UPDATE worktree_artifacts
         SET status = ?1, measured_bytes = COALESCE(?2, measured_bytes), updated_at = ?3,
             cleaned_at = CASE WHEN ?1 IN ('cleaned', 'cleaned_branch_retained') THEN ?3 ELSE cleaned_at END
         WHERE worktree_path = ?4 AND cwd = ?5",
        params![
            status,
            measured_bytes.map(|value| value.max(0)),
            now,
            worktree_path,
            cwd
        ],
    )?;
    Ok(())
}

pub(super) fn delete_creating(
    db_path: &str,
    worktree_path: &str,
    cwd: &str,
) -> rusqlite::Result<()> {
    let db = open_db(db_path)?;
    db.execute(
        "DELETE FROM worktree_artifacts
         WHERE worktree_path = ?1 AND cwd = ?2 AND status = 'creating'",
        params![worktree_path, cwd],
    )?;
    Ok(())
}

pub(super) fn list(
    db_path: &str,
    retained_statuses: &[String],
    job_id: &str,
) -> rusqlite::Result<Vec<Value>> {
    let db = open_db(db_path)?;
    let placeholders = std::iter::repeat_n("?", retained_statuses.len())
        .collect::<Vec<_>>()
        .join(", ");
    let query =
        format!(
        "SELECT worktree_path, cwd, branch, job_id, status, measured_bytes, created_at, updated_at
         FROM worktree_artifacts
         WHERE status IN ({placeholders}){} ORDER BY created_at DESC",
        if job_id.is_empty() { "" } else { " AND job_id = ?" }
    );
    let mut values: Vec<String> = retained_statuses.to_vec();
    if !job_id.is_empty() {
        values.push(job_id.to_owned());
    }
    let mut statement = db.prepare(&query)?;
    let rows = statement.query_map(params_from_iter(values.iter()), |row| {
        Ok(json!({
            "worktreePath": row.get::<_, String>(0)?,
            "cwd": row.get::<_, String>(1)?,
            "branch": row.get::<_, String>(2)?,
            "jobId": row.get::<_, String>(3)?,
            "status": row.get::<_, String>(4)?,
            "measuredBytes": row.get::<_, i64>(5)?,
            "createdAt": row.get::<_, String>(6)?,
            "updatedAt": row.get::<_, String>(7)?,
        }))
    })?;
    rows.collect()
}

pub(super) fn recover_claims(
    db_path: &str,
    now: &str,
    alive_job_ids: &[String],
) -> rusqlite::Result<Vec<String>> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rows = {
        let mut statement = tx.prepare(
            "SELECT worktree_path, cwd, job_id FROM worktree_artifacts WHERE status = 'in_use'",
        )?;
        statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut recovered = Vec::new();
    for (path, cwd, job_id) in rows {
        if alive_job_ids.iter().any(|alive| alive == &job_id) {
            continue;
        }
        let changed = tx.execute(
            "UPDATE worktree_artifacts SET status = 'retained', updated_at = ?1
             WHERE worktree_path = ?2 AND cwd = ?3 AND status = 'in_use' AND job_id = ?4",
            params![now, path, cwd, job_id],
        )?;
        if changed == 1 {
            recovered.push(path);
        }
    }
    tx.commit()?;
    Ok(recovered)
}

pub(super) fn release_claim(
    db_path: &str,
    worktree_path: &str,
    cwd: &str,
    job_id: &str,
    now: &str,
) -> rusqlite::Result<()> {
    let db = open_db(db_path)?;
    db.execute(
        "UPDATE worktree_artifacts SET status = 'retained', updated_at = ?1
         WHERE worktree_path = ?2 AND cwd = ?3 AND job_id = ?4 AND status = 'in_use'",
        params![now, worktree_path, cwd, job_id],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn claim_retained(
    db_path: &str,
    cwd: &str,
    worktree_path: &str,
    job_id: &str,
    dry_run: bool,
    now: &str,
    now_ms: i64,
    alive_job_ids: &[String],
    probed_owner: &str,
    probed_status: &str,
    path_exists: bool,
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let has_locks: bool = tx
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='locks'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if has_locks {
        let held: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM locks WHERE cwd = ?1
                 AND ((lock_mode = 'serial_integration' AND expires_at > ?2) OR expires_at = ?3)
                 LIMIT 1",
                params![cwd, now_ms, 9_007_199_254_740_991_i64],
                |row| row.get(0),
            )
            .optional()?;
        if held.is_some() {
            tx.rollback()?;
            return Ok(json!({
                "ok": false,
                "errorType": "worktree_in_use",
                "error": "An integration or unconfirmed process containment is holding this repository's worktrees.",
                "suggestedFix": "Wait for integration or resolve the diagnosed containment quarantine before retrying.",
            }));
        }
    }
    let row: Option<(String, String, String, String)> = tx
        .query_row(
            "SELECT worktree_path, cwd, branch, job_id FROM worktree_artifacts
             WHERE worktree_path = ?1 AND cwd = ?2",
            params![worktree_path, cwd],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let status: Option<String> = tx
        .query_row(
            "SELECT status FROM worktree_artifacts WHERE worktree_path = ?1 AND cwd = ?2",
            params![worktree_path, cwd],
            |row| row.get(0),
        )
        .optional()?;
    let status = status.unwrap_or_default();
    let owner_alive = row.is_some()
        && matches!(status.as_str(), "retained" | "in_use")
        && row
            .as_ref()
            .is_some_and(|(_, _, _, owner)| alive_job_ids.iter().any(|alive| alive == owner));
    let stale = status == "in_use"
        && probed_status == "in_use"
        && row
            .as_ref()
            .is_some_and(|(_, _, _, owner)| owner == probed_owner)
        && !owner_alive;
    let contested = status == "in_use" && !stale;
    let usable = row.is_some()
        && !owner_alive
        && !contested
        && (status == "retained" || stale)
        && path_exists;
    let mut claimed = usable;
    if usable && !dry_run {
        if stale {
            tx.execute(
                "UPDATE worktree_artifacts SET status = 'retained', updated_at = ?1
                 WHERE worktree_path = ?2 AND cwd = ?3 AND status = 'in_use' AND job_id = ?4",
                params![now, worktree_path, cwd, row.as_ref().unwrap().3],
            )?;
        }
        claimed = tx.execute(
            "UPDATE worktree_artifacts SET status = 'in_use', job_id = ?1, updated_at = ?2
             WHERE worktree_path = ?3 AND cwd = ?4 AND status = 'retained'",
            params![job_id, now, worktree_path, cwd],
        )? == 1;
    }
    tx.commit()?;
    if !claimed {
        let in_use = owner_alive || contested;
        return Ok(json!({
            "ok": false,
            "errorType": if in_use { "worktree_in_use" } else { "worktree_not_retained" },
            "error": if in_use {
                "A job is running in this worktree."
            } else {
                "The path is not a present retained worktree registered for this repository."
            },
            "suggestedFix": if in_use {
                "Wait for the owning job to finish, then retry."
            } else {
                "Use the Worktree path of a finished job in this repository."
            },
        }));
    }
    let (path, row_cwd, branch, owner) = row.unwrap();
    Ok(json!({
        "ok": true,
        "continuedFrom": owner.clone(),
        "branch": branch.clone(),
        "row": {
            "worktree_path": path,
            "cwd": row_cwd,
            "branch": branch,
            "job_id": owner,
        },
    }))
}

#[cfg(test)]
mod tests;
