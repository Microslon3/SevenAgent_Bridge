//! Retention pruning for the project state database.
//!
//! The in-memory queue/pipeline maps and the five-minute throttle stay in Node.
//! This module owns the SQLite transaction that expires locks and removes
//! retained queue, audit, integration and worktree rows.

use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatePruneRequest {
    pub db_path: String,
    pub now_ms: i64,
    pub queue_cutoff: String,
    pub audit_cutoff: i64,
    pub audit_cutoff_iso: String,
    pub terminal_pipeline_max_rows: i64,
    pub terminal_job_max_rows: i64,
    pub terminal_integration_max_rows: i64,
}

const TERMINAL: &str = "'completed', 'failed', 'cancelled', 'interrupted', 'not_resumable'";
const AUDIT_CLOSED: &str = "'released', 'expired', 'quarantine_released'";
const INTEGRATION_CLOSED: &str = "'committed', 'rolled_back', 'recovered_noop'";
const ACTIVE_PIPELINE: &str = "'completed', 'failed', 'cancelled'";

pub fn prune(request: StatePruneRequest) -> Value {
    match prune_inner(&request) {
        Ok(counts) => json!({ "ok": true, "counts": counts }),
        Err(error) => json!({
            "ok": false,
            "errorType": "state_prune_unavailable",
            "error": error.to_string(),
        }),
    }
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

fn prune_inner(request: &StatePruneRequest) -> rusqlite::Result<Value> {
    let mut db = open_db(&request.db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let has_queue_locks: bool = tx
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='queue_job_locks'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    let has_worker_binding = has_queue_locks
        && tx.query_row(
            "SELECT COUNT(*) = 2 FROM pragma_table_info('opencode_jobs')
         WHERE name IN ('owner_generation', 'child_process_id')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
    // Match expireLocksFromDb: an expired lease can still protect a launched worker.
    let still_owned = if has_worker_binding {
        "AND NOT EXISTS (
           SELECT 1 FROM queue_job_locks AS binding JOIN opencode_jobs AS job
             ON job.job_id = binding.job_id AND job.owner_generation = binding.owner_generation
           WHERE binding.lock_id = locks.run_id AND job.child_process_id > 0
             AND job.status IN ('running', 'validating', 'reviewing', 'testing')
         )"
    } else {
        ""
    };
    let (expired_locks, expired_runs) = {
        let mut statement = tx.prepare(&format!(
            "DELETE FROM locks WHERE expires_at <= ?1 {still_owned} RETURNING run_id"
        ))?;
        let rows = statement.query_map([request.now_ms], |row| row.get::<_, String>(0))?;
        let mut count = 0;
        let mut runs = std::collections::BTreeSet::new();
        for row in rows {
            count += 1;
            runs.insert(row?);
        }
        (count, runs)
    };
    if has_queue_locks && !expired_runs.is_empty() {
        for run_id in &expired_runs {
            tx.execute(
                "DELETE FROM queue_job_locks WHERE lock_id = ?1
                 AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = queue_job_locks.lock_id)",
                [run_id],
            )?;
        }
    }
    let mut expired_run_count = 0;
    for run_id in &expired_runs {
        expired_run_count += tx.execute(
            "UPDATE runs
             SET status = 'expired', finished_at = COALESCE(finished_at, ?1)
             WHERE run_id = ?2 AND status = 'running'
               AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = runs.run_id)",
            params![request.now_ms, run_id],
        )?;
    }
    let previews = tx.execute(
        "DELETE FROM consumed_integration_previews WHERE expires_at <= ?1",
        [request.now_ms],
    )?;
    let changed_files = tx.execute(
        &format!(
            "DELETE FROM changed_files
             WHERE run_id IN (
               SELECT run_id FROM runs
               WHERE status IN ({AUDIT_CLOSED}) AND finished_at IS NOT NULL AND finished_at < ?
             )"
        ),
        [request.audit_cutoff],
    )?;
    let runs = tx.execute(
        &format!(
            "DELETE FROM runs
             WHERE status IN ({AUDIT_CLOSED}) AND finished_at IS NOT NULL AND finished_at < ?
               AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = runs.run_id)"
        ),
        [request.audit_cutoff],
    )?;
    let pipelines = tx.execute(
        &format!(
            "DELETE FROM opencode_pipelines
             WHERE status IN ({TERMINAL}) AND updated_at < ?"
        ),
        [request.queue_cutoff.as_str()],
    )?;
    let jobs_old = tx.execute(
        &format!(
            "DELETE FROM opencode_jobs AS job
             WHERE job.status IN ({TERMINAL})
               AND COALESCE(NULLIF(job.finished_at, ''), NULLIF(job.updated_at, ''), job.created_at) < ?
               AND NOT EXISTS (
                 SELECT 1 FROM opencode_pipeline_children AS relation
                 WHERE relation.job_id = job.job_id
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM opencode_pipelines AS pipeline,
                      json_each(CASE WHEN json_valid(pipeline.record_json) THEN pipeline.record_json ELSE '{{}}' END, '$.queueJobIds') AS child
                 WHERE CAST(child.value AS TEXT) = job.job_id
               )"
        ),
        [request.queue_cutoff.as_str()],
    )?;
    let integration_files_old = tx.execute(
        &format!(
            "DELETE FROM integration_operation_files
             WHERE operation_id IN (
               SELECT operation_id FROM integration_operations
               WHERE status IN ({INTEGRATION_CLOSED})
                 AND finished_at IS NOT NULL AND finished_at < ?
                 AND NOT EXISTS (
                   SELECT 1 FROM opencode_pipelines AS pipeline
                   WHERE pipeline.pipeline_id = integration_operations.pipeline_id
                     AND pipeline.status NOT IN ({ACTIVE_PIPELINE})
                 )
             )"
        ),
        [request.audit_cutoff_iso.as_str()],
    )?;
    let integration_ops_old = tx.execute(
        &format!(
            "DELETE FROM integration_operations
             WHERE status IN ({INTEGRATION_CLOSED})
               AND finished_at IS NOT NULL AND finished_at < ?
               AND NOT EXISTS (
                 SELECT 1 FROM opencode_pipelines AS pipeline
                 WHERE pipeline.pipeline_id = integration_operations.pipeline_id
                   AND pipeline.status NOT IN ({ACTIVE_PIPELINE})
               )"
        ),
        [request.audit_cutoff_iso.as_str()],
    )?;
    let pipelines_capped = tx.execute(
        "DELETE FROM opencode_pipelines
         WHERE pipeline_id IN (
           SELECT pipeline_id FROM opencode_pipelines
           WHERE status IN ('completed', 'failed', 'cancelled')
           ORDER BY updated_at DESC, pipeline_id DESC
           LIMIT -1 OFFSET ?1
         )",
        [request.terminal_pipeline_max_rows],
    )?;
    let jobs_capped = tx.execute(
        &format!(
            "DELETE FROM opencode_jobs
             WHERE job_id IN (
               SELECT job.job_id FROM opencode_jobs AS job
               WHERE job.status IN ({TERMINAL})
                 AND NOT EXISTS (
                   SELECT 1 FROM opencode_pipeline_children AS relation WHERE relation.job_id = job.job_id
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM opencode_pipelines AS pipeline,
                        json_each(CASE WHEN json_valid(pipeline.record_json) THEN pipeline.record_json ELSE '{{}}' END, '$.queueJobIds') AS child
                   WHERE CAST(child.value AS TEXT) = job.job_id
                 )
               ORDER BY COALESCE(NULLIF(job.finished_at, ''), NULLIF(job.updated_at, ''), job.created_at) DESC, job.job_id DESC
               LIMIT -1 OFFSET ?
             )"
        ),
        [request.terminal_job_max_rows],
    )?;
    let integration_files_capped = tx.execute(
        &format!(
            "DELETE FROM integration_operation_files
             WHERE operation_id IN (
               SELECT operation_id FROM integration_operations
               WHERE status IN ({INTEGRATION_CLOSED})
                 AND NOT EXISTS (
                   SELECT 1 FROM opencode_pipelines AS pipeline
                   WHERE pipeline.pipeline_id = integration_operations.pipeline_id
                     AND pipeline.status NOT IN ({ACTIVE_PIPELINE})
                 )
               ORDER BY COALESCE(finished_at, updated_at) DESC, operation_id DESC
               LIMIT -1 OFFSET ?
             )"
        ),
        [request.terminal_integration_max_rows],
    )?;
    let integration_ops_capped = tx.execute(
        &format!(
            "DELETE FROM integration_operations
             WHERE operation_id IN (
               SELECT operation_id FROM integration_operations
               WHERE status IN ({INTEGRATION_CLOSED})
                 AND NOT EXISTS (
                   SELECT 1 FROM opencode_pipelines AS pipeline
                   WHERE pipeline.pipeline_id = integration_operations.pipeline_id
                     AND pipeline.status NOT IN ({ACTIVE_PIPELINE})
                 )
               ORDER BY COALESCE(finished_at, updated_at) DESC, operation_id DESC
               LIMIT -1 OFFSET ?
             )"
        ),
        [request.terminal_integration_max_rows],
    )?;
    let worktrees = tx.execute(
        "DELETE FROM worktree_artifacts
         WHERE status IN ('cleaned', 'cleaned_branch_retained')
           AND cleaned_at IS NOT NULL AND cleaned_at < ?1",
        [request.audit_cutoff_iso.as_str()],
    )?;
    tx.commit()?;
    Ok(json!({
        "expiredLocks": expired_locks,
        "expiredRuns": expired_run_count,
        "previews": previews,
        "changedFiles": changed_files,
        "runs": runs,
        "pipelines": pipelines,
        "jobsByAge": jobs_old,
        "integrationFilesByAge": integration_files_old,
        "integrationOperationsByAge": integration_ops_old,
        "pipelinesCapped": pipelines_capped,
        "jobsCapped": jobs_capped,
        "integrationFilesCapped": integration_files_capped,
        "integrationOperationsCapped": integration_ops_capped,
        "worktreeArtifacts": worktrees,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn fixture() -> (String, Connection) {
        let path = crate::test_paths::unique_temp_path("bridge-prune", ".sqlite");
        let path_string = path.to_string_lossy().into_owned();
        let db = Connection::open(&path_string).unwrap();
        db.execute_batch(
            "CREATE TABLE locks (normalized_path TEXT, owner_agent TEXT, acquisition_origin TEXT, run_id TEXT,
               token TEXT, lock_mode TEXT, expires_at INTEGER, created_at INTEGER, cwd TEXT, task TEXT,
               PRIMARY KEY (normalized_path, run_id));
             CREATE TABLE runs (run_id TEXT PRIMARY KEY, agent TEXT, status TEXT, started_at INTEGER, finished_at INTEGER);
             CREATE TABLE changed_files (run_id TEXT, path TEXT, allowed INTEGER);
             CREATE TABLE queue_job_locks (lock_id TEXT PRIMARY KEY, job_id TEXT, owner_generation TEXT);
             CREATE TABLE consumed_integration_previews (preview_id TEXT PRIMARY KEY, expires_at INTEGER, consumed_at INTEGER);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, record_json TEXT);
             CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT, created_at TEXT,
               PRIMARY KEY (pipeline_id, ordinal), UNIQUE (job_id));
             CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, status TEXT, created_at TEXT, updated_at TEXT,
               finished_at TEXT, record_json TEXT);
             CREATE TABLE integration_operations (operation_id TEXT PRIMARY KEY, pipeline_id TEXT, status TEXT,
               updated_at TEXT, finished_at TEXT);
             CREATE TABLE integration_operation_files (operation_id TEXT, ordinal INTEGER, path TEXT,
               PRIMARY KEY (operation_id, ordinal), FOREIGN KEY (operation_id) REFERENCES integration_operations(operation_id));
             CREATE TABLE worktree_artifacts (worktree_path TEXT PRIMARY KEY, status TEXT, cleaned_at TEXT);",
        )
        .unwrap();
        (path_string, db)
    }

    #[test]
    fn pruning_expires_locks_and_removes_old_retained_rows() {
        let (path, db) = fixture();
        db.execute_batch(
            "INSERT INTO locks VALUES ('p', 'a', 'legacy', 'run-old', 't', 'write', 1, 1, '', '');
             INSERT INTO queue_job_locks VALUES ('run-old', 'job-old', 'g');
             INSERT INTO runs VALUES ('run-old', 'a', 'running', 1, NULL);
             INSERT INTO runs VALUES ('run-released', 'a', 'released', 1, 1000);
             INSERT INTO changed_files VALUES ('run-old', 'p', 1);
             INSERT INTO changed_files VALUES ('run-released', 'p', 1);
             INSERT INTO consumed_integration_previews VALUES ('preview', 1, 1);
             INSERT INTO opencode_pipelines VALUES ('pipe-old', 'completed', '2000-01-01T00:00:00.000Z', '{}');
             INSERT INTO opencode_jobs VALUES ('job-old', 'completed', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}');
             INSERT INTO opencode_jobs VALUES ('job-child', 'completed', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '{}');
             INSERT INTO opencode_pipeline_children VALUES ('pipe-old', 0, 'job-child', '2000-01-01T00:00:00.000Z');
             INSERT INTO integration_operations VALUES ('op-old', 'pipe-old', 'committed', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
             INSERT INTO integration_operation_files VALUES ('op-old', 0, 'p');
             INSERT INTO worktree_artifacts VALUES ('wt', 'cleaned', '2000-01-01T00:00:00.000Z');",
        )
        .unwrap();
        let outcome = prune(StatePruneRequest {
            db_path: path.clone(),
            now_ms: 10_000,
            queue_cutoff: "2020-01-01T00:00:00.000Z".into(),
            audit_cutoff: 5_000,
            audit_cutoff_iso: "2020-01-01T00:00:00.000Z".into(),
            terminal_pipeline_max_rows: 100,
            terminal_job_max_rows: 100,
            terminal_integration_max_rows: 100,
        });
        assert_eq!(outcome["ok"], true);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM locks", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM runs", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT status FROM runs WHERE run_id='run-old'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "expired"
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM runs WHERE run_id='run-released'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM changed_files", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM opencode_jobs WHERE job_id='job-old'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM opencode_pipeline_children WHERE job_id='job-child'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM integration_operations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worktree_artifacts", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
