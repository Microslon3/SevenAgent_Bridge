//! SQLite state schema creation and additive migrations.
//!
//! Encryption migration, legacy secret scrubbing, retention pruning and
//! filesystem/path validation stay in Node. This module owns the idempotent
//! DDL and compatibility columns for the project state database.

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const BASE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS locks (
  normalized_path TEXT NOT NULL,
  owner_agent TEXT NOT NULL,
  acquisition_origin TEXT NOT NULL DEFAULT 'legacy',
  run_id TEXT NOT NULL,
  token TEXT NOT NULL,
  lock_mode TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  cwd TEXT,
  task TEXT,
  PRIMARY KEY (normalized_path, run_id)
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  status TEXT NOT NULL,
  lock_mode TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS changed_files (
  run_id TEXT NOT NULL,
  path TEXT NOT NULL,
  allowed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS opencode_jobs (
  job_id TEXT PRIMARY KEY,
  cwd TEXT,
  status TEXT NOT NULL,
  agent TEXT NOT NULL,
  mode TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  record_json TEXT NOT NULL,
  idempotency_key TEXT,
  request_encrypted TEXT,
  result_encrypted TEXT
);
CREATE TABLE IF NOT EXISTS opencode_pipelines (
  pipeline_id TEXT PRIMARY KEY,
  cwd TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  record_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  request_encrypted TEXT,
  details_encrypted TEXT
);
CREATE TABLE IF NOT EXISTS bridge_instances (
  instance_id TEXT PRIMARY KEY,
  process_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL
);
"#;

const DIRECT_RUN_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS opencode_direct_runs (
  run_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  status TEXT NOT NULL,
  error_type TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  agent TEXT NOT NULL,
  configured_model TEXT NOT NULL DEFAULT '',
  model_evidence_present INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS opencode_direct_runs_retention_idx
  ON opencode_direct_runs (finished_at, started_at);
"#;

const DIRECT_RUN_COLUMNS: &[(&str, &str)] = &[
    ("kind", "TEXT NOT NULL DEFAULT 'direct'"),
    ("job_id", "TEXT NOT NULL DEFAULT ''"),
    ("runner_profile", "TEXT NOT NULL DEFAULT ''"),
    ("codex_profile", "TEXT NOT NULL DEFAULT ''"),
    ("agent_run_ms", "INTEGER"),
    ("startup_ms", "INTEGER"),
    ("provider_wait_ms", "INTEGER"),
    ("usage_steps", "INTEGER"),
    ("tokens_input", "INTEGER"),
    ("tokens_output", "INTEGER"),
    ("tokens_reasoning", "INTEGER"),
    ("tokens_cache_read", "INTEGER"),
    ("tokens_cache_write", "INTEGER"),
    ("cost", "REAL"),
    ("provider_retry_warnings", "INTEGER"),
    ("owner_instance_id", "TEXT NOT NULL DEFAULT ''"),
    ("owner_process_id", "INTEGER"),
    ("result_sealed", "TEXT"),
    ("result_chars", "INTEGER"),
];

const QUEUE_LEASE_COLUMNS: &[(&str, &str)] = &[
    ("owner_instance_id", "TEXT"),
    ("owner_process_id", "INTEGER"),
    ("owner_generation", "TEXT"),
    ("updated_at", "TEXT"),
    ("heartbeat_at", "TEXT"),
    ("lease_expires_at", "TEXT"),
    ("cancellation_requested_at", "TEXT"),
    ("child_process_id", "INTEGER"),
    ("child_process_started_at", "TEXT"),
    ("revision", "INTEGER NOT NULL DEFAULT 0"),
    ("idempotency_key", "TEXT"),
    ("request_encrypted", "TEXT"),
    ("result_encrypted", "TEXT"),
];

const QUEUE_INDEXES: &str = r#"
CREATE UNIQUE INDEX IF NOT EXISTS opencode_jobs_idempotency_idx
  ON opencode_jobs (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE INDEX IF NOT EXISTS opencode_jobs_created_idx ON opencode_jobs (created_at DESC);
CREATE INDEX IF NOT EXISTS opencode_jobs_status_created_idx ON opencode_jobs (status, created_at DESC);
CREATE INDEX IF NOT EXISTS opencode_jobs_retry_decision_idx ON opencode_jobs (job_id)
  WHERE status IN ('failed', 'interrupted') AND request_encrypted IS NOT NULL AND request_encrypted <> ''
  AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
  AND json_type(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END) = 'object'
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.parentJobId'), '') = ''
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.requeuedAs'), '') = ''
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.completionOutcome'), '') <> 'gave_up'
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.retryDecisionOutcome'), '') NOT IN ('requeued', 'gave_up', 'none', 'not_eligible', 'resume_disabled')
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.cancellationRequested'), 0) = 0
  AND COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.cancellationRequestedAt'), '') = ''
  AND (COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.retryDecisionPendingAt'), '') <> ''
    OR COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.retryDeferredAt'), '') <> ''
    OR CAST(COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.maxAttempts'), 0) AS INTEGER) > 0
    OR CAST(COALESCE(json_extract(CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END, '$.retryAttempt'), 0) AS INTEGER) > 0);
CREATE INDEX IF NOT EXISTS opencode_jobs_open_integration_idx ON opencode_jobs (job_id)
  WHERE status = 'completed' AND json_valid(record_json)
    AND json_extract(record_json, '$.autoIntegrateRequested') = 1
    AND (json_extract(record_json, '$.autoIntegration.status') IS NULL
      OR json_extract(record_json, '$.autoIntegration.status') IN ('waiting_for_lock', 'integrating'));
CREATE INDEX IF NOT EXISTS opencode_jobs_committed_worktree_idx ON opencode_jobs (job_id)
  WHERE status = 'completed' AND json_valid(record_json)
    AND json_extract(record_json, '$.autoIntegration.status') IN ('committed', 'already_committed')
    AND COALESCE(json_extract(record_json, '$.worktreePath'), '') <> '';
CREATE INDEX IF NOT EXISTS opencode_jobs_gave_up_idx ON opencode_jobs (job_id)
  WHERE json_valid(record_json) AND json_extract(record_json, '$.completionOutcome') = 'gave_up';
CREATE INDEX IF NOT EXISTS opencode_jobs_auto_committed_idx ON opencode_jobs (job_id)
  WHERE json_valid(record_json) AND json_extract(record_json, '$.autoIntegration.status') = 'committed';
CREATE TABLE IF NOT EXISTS queue_job_locks (
  lock_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  owner_generation TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_job_locks_job_idx ON queue_job_locks (job_id, owner_generation);
CREATE INDEX IF NOT EXISTS opencode_jobs_unsealed_idx ON opencode_jobs (job_id)
  WHERE result_encrypted IS NULL OR result_encrypted = '';
"#;

const PIPELINE_REVISION_COLUMNS: &[(&str, &str)] = &[
    ("revision", "INTEGER NOT NULL DEFAULT 0"),
    ("request_encrypted", "TEXT"),
    ("details_encrypted", "TEXT"),
    ("owner_instance_id", "TEXT NOT NULL DEFAULT ''"),
    ("owner_generation", "TEXT NOT NULL DEFAULT ''"),
    ("owner_heartbeat_at", "TEXT NOT NULL DEFAULT ''"),
    ("owner_lease_expires_at", "TEXT NOT NULL DEFAULT ''"),
    ("expected_child_count", "INTEGER NOT NULL DEFAULT 0"),
    ("batch_state", "TEXT NOT NULL DEFAULT 'unstarted'"),
    ("cleanup_state", "TEXT NOT NULL DEFAULT 'none'"),
    ("queue_mode", "TEXT NOT NULL DEFAULT 'legacy'"),
];

const PIPELINE_REVISION_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS opencode_pipeline_children (
  pipeline_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  job_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pipeline_id, ordinal),
  UNIQUE (job_id),
  FOREIGN KEY (pipeline_id) REFERENCES opencode_pipelines(pipeline_id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES opencode_jobs(job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS opencode_pipeline_children_job_idx
  ON opencode_pipeline_children (job_id);
CREATE INDEX IF NOT EXISTS opencode_pipelines_owner_lease_idx
  ON opencode_pipelines (status, owner_lease_expires_at);
CREATE INDEX IF NOT EXISTS opencode_pipelines_created_idx
  ON opencode_pipelines (created_at DESC);
CREATE INDEX IF NOT EXISTS opencode_pipelines_status_created_idx
  ON opencode_pipelines (status, created_at DESC);
UPDATE opencode_pipelines
SET owner_instance_id = COALESCE(NULLIF(owner_instance_id, ''), json_extract(record_json, '$.ownerInstanceId'), ''),
    owner_generation = COALESCE(NULLIF(owner_generation, ''), json_extract(record_json, '$.ownerGeneration'), ''),
    owner_heartbeat_at = COALESCE(NULLIF(owner_heartbeat_at, ''), json_extract(record_json, '$.ownerHeartbeatAt'), ''),
    owner_lease_expires_at = COALESCE(NULLIF(owner_lease_expires_at, ''), json_extract(record_json, '$.ownerLeaseExpiresAt'), ''),
    expected_child_count = CASE
      WHEN expected_child_count > 0 THEN expected_child_count
      ELSE COALESCE(json_array_length(record_json, '$.queueJobIds'), 0)
    END,
    batch_state = CASE
      WHEN batch_state <> 'unstarted' THEN batch_state
      WHEN queue_mode = 'sqlite' AND json_extract(record_json, '$.queueMode') = 'sqlite'
        AND status = 'planned' AND batch_state = 'unstarted'
        AND json_type(record_json, '$.queueJobIds') = 'array'
        AND json_array_length(record_json, '$.queueJobIds') = 0
        AND CASE WHEN expected_child_count > 0 THEN expected_child_count
                 ELSE COALESCE(json_array_length(record_json, '$.queueJobIds'), 0) END = 0
        AND (json_type(record_json, '$.batchState') IS NULL
          OR json_extract(record_json, '$.batchState') = 'unstarted')
      THEN batch_state
      WHEN COALESCE(json_array_length(record_json, '$.queueJobIds'), 0) > 0
        OR status = 'running'
        OR EXISTS (
          SELECT 1 FROM opencode_jobs AS legacy_child
          WHERE CASE WHEN json_valid(legacy_child.record_json)
            THEN json_extract(legacy_child.record_json, '$.parentJobId') = opencode_pipelines.pipeline_id
            ELSE 0 END
        )
      THEN 'legacy'
      ELSE batch_state
    END
WHERE CASE WHEN json_valid(record_json) THEN
  owner_instance_id IS NOT COALESCE(NULLIF(owner_instance_id, ''), json_extract(record_json, '$.ownerInstanceId'), '')
  OR owner_generation IS NOT COALESCE(NULLIF(owner_generation, ''), json_extract(record_json, '$.ownerGeneration'), '')
  OR owner_heartbeat_at IS NOT COALESCE(NULLIF(owner_heartbeat_at, ''), json_extract(record_json, '$.ownerHeartbeatAt'), '')
  OR owner_lease_expires_at IS NOT COALESCE(NULLIF(owner_lease_expires_at, ''), json_extract(record_json, '$.ownerLeaseExpiresAt'), '')
  OR expected_child_count IS NOT CASE
    WHEN expected_child_count > 0 THEN expected_child_count
    ELSE COALESCE(json_array_length(record_json, '$.queueJobIds'), 0)
  END
  OR batch_state IS NOT CASE
    WHEN batch_state <> 'unstarted' THEN batch_state
    WHEN queue_mode = 'sqlite' AND json_extract(record_json, '$.queueMode') = 'sqlite'
      AND status = 'planned' AND batch_state = 'unstarted'
      AND json_type(record_json, '$.queueJobIds') = 'array'
      AND json_array_length(record_json, '$.queueJobIds') = 0
      AND CASE WHEN expected_child_count > 0 THEN expected_child_count
               ELSE COALESCE(json_array_length(record_json, '$.queueJobIds'), 0) END = 0
      AND (json_type(record_json, '$.batchState') IS NULL
        OR json_extract(record_json, '$.batchState') = 'unstarted')
    THEN batch_state
    WHEN COALESCE(json_array_length(record_json, '$.queueJobIds'), 0) > 0
      OR status = 'running'
      OR EXISTS (
        SELECT 1 FROM opencode_jobs AS legacy_child
        WHERE CASE WHEN json_valid(legacy_child.record_json)
          THEN json_extract(legacy_child.record_json, '$.parentJobId') = opencode_pipelines.pipeline_id
          ELSE 0 END
      )
    THEN 'legacy'
    ELSE batch_state
  END
ELSE 0 END;
"#;

const OTHER_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS integration_operations (
  operation_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  pipeline_id TEXT NOT NULL DEFAULT '',
  pipeline_job_id TEXT NOT NULL DEFAULT '',
  owner_instance_id TEXT NOT NULL,
  owner_generation TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  target_head TEXT NOT NULL,
  target_state_sha256 TEXT NOT NULL,
  pre_index_sha256 TEXT NOT NULL,
  patch_sha256 TEXT NOT NULL,
  source_base_commit TEXT NOT NULL,
  source_state_sha256 TEXT NOT NULL,
  contract_sha256 TEXT NOT NULL,
  affected_paths_json TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS integration_operation_files (
  operation_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  path TEXT NOT NULL,
  pre_kind TEXT NOT NULL,
  pre_mode INTEGER NOT NULL DEFAULT 0,
  pre_sha256 TEXT NOT NULL,
  pre_encrypted TEXT,
  post_sha256 TEXT NOT NULL,
  post_encrypted TEXT NOT NULL,
  PRIMARY KEY (operation_id, ordinal),
  UNIQUE (operation_id, path),
  FOREIGN KEY (operation_id) REFERENCES integration_operations(operation_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS integration_operations_recovery_idx
  ON integration_operations (cwd, status, updated_at);
CREATE INDEX IF NOT EXISTS integration_operations_pipeline_idx
  ON integration_operations (pipeline_id, pipeline_job_id);
CREATE INDEX IF NOT EXISTS integration_operation_files_operation_idx
  ON integration_operation_files (operation_id, ordinal);
CREATE TABLE IF NOT EXISTS consumed_integration_previews (
  preview_id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS consumed_integration_previews_expiry_idx
  ON consumed_integration_previews (expires_at);
CREATE TABLE IF NOT EXISTS worktree_artifacts (
  worktree_path TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  branch TEXT NOT NULL,
  job_id TEXT NOT NULL,
  status TEXT NOT NULL,
  measured_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cleaned_at TEXT
);
CREATE TABLE IF NOT EXISTS integration_worktree_cleanup (
  worktree_path TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  branch TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS worktree_artifacts_capacity_idx
  ON worktree_artifacts (cwd, status, updated_at);
"#;

const FINAL_INDEXES: &str = r#"
CREATE INDEX IF NOT EXISTS locks_expires_at_idx ON locks (expires_at);
CREATE INDEX IF NOT EXISTS runs_retention_idx ON runs (status, finished_at);
CREATE INDEX IF NOT EXISTS changed_files_run_idx ON changed_files (run_id);
CREATE INDEX IF NOT EXISTS opencode_jobs_lease_idx ON opencode_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS opencode_jobs_retention_idx ON opencode_jobs (status, finished_at);
CREATE INDEX IF NOT EXISTS opencode_pipelines_retention_idx ON opencode_pipelines (status, updated_at);
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSchemaRequest {
    pub db_path: String,
}

pub fn apply(request: StateSchemaRequest) -> Value {
    match apply_inner(&request.db_path) {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({
            "ok": false,
            "errorType": "state_schema_unavailable",
            "error": error.to_string(),
        }),
    }
}

fn open_db(path: &str) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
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

fn apply_inner(path: &str) -> rusqlite::Result<()> {
    let db = open_db(path)?;
    db.execute_batch(BASE_SCHEMA)?;
    db.execute_batch(DIRECT_RUN_SCHEMA)?;
    ensure_lock_schema(&db)?;
    ensure_column(
        &db,
        "locks",
        "acquisition_origin",
        "TEXT NOT NULL DEFAULT 'legacy'",
    )?;
    ensure_column(&db, "locks", "edits_checkout", "INTEGER")?;
    ensure_column(&db, "runs", "containment", "TEXT NOT NULL DEFAULT ''")?;
    for (column, definition) in QUEUE_LEASE_COLUMNS {
        ensure_column(&db, "opencode_jobs", column, definition)?;
    }
    db.execute_batch(QUEUE_INDEXES)?;
    for (column, definition) in PIPELINE_REVISION_COLUMNS {
        ensure_column(&db, "opencode_pipelines", column, definition)?;
    }
    db.execute_batch(PIPELINE_REVISION_SQL)?;
    db.execute_batch(OTHER_SCHEMA)?;
    ensure_column(
        &db,
        "integration_operation_files",
        "pre_index_entry_sha256",
        "TEXT",
    )?;
    for (column, definition) in DIRECT_RUN_COLUMNS {
        ensure_column(&db, "opencode_direct_runs", column, definition)?;
    }
    db.execute_batch(FINAL_INDEXES)?;
    Ok(())
}

fn ensure_column(
    db: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> rusqlite::Result<()> {
    let sql = format!("PRAGMA table_info({table})");
    let mut statement = db.prepare(&sql)?;
    let columns = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in columns {
        if name? == column {
            return Ok(());
        }
    }
    let alteration = format!("ALTER TABLE {table} ADD COLUMN {column} {definition}");
    match db.execute_batch(&alteration) {
        Ok(()) => Ok(()),
        Err(error)
            if error
                .to_string()
                .to_lowercase()
                .contains("duplicate column") =>
        {
            Ok(())
        }
        Err(error) => Err(error),
    }
}

fn ensure_lock_schema(db: &Connection) -> rusqlite::Result<()> {
    let mut statement = db.prepare("PRAGMA table_info(locks)")?;
    let mut primary = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
        })?
        .filter_map(Result::ok)
        .filter(|(_, key)| *key > 0)
        .collect::<Vec<_>>();
    primary.sort_by_key(|(_, key)| *key);
    let composite =
        primary.len() == 2 && primary[0].0 == "normalized_path" && primary[1].0 == "run_id";
    if composite {
        return Ok(());
    }
    db.execute_batch(
        "BEGIN IMMEDIATE;
         ALTER TABLE locks RENAME TO locks_legacy_single_path;
         CREATE TABLE locks (
           normalized_path TEXT NOT NULL,
           owner_agent TEXT NOT NULL,
           acquisition_origin TEXT NOT NULL DEFAULT 'legacy',
           run_id TEXT NOT NULL,
           token TEXT NOT NULL,
           lock_mode TEXT NOT NULL,
           expires_at INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           cwd TEXT,
           task TEXT,
           PRIMARY KEY (normalized_path, run_id)
         );
         INSERT OR IGNORE INTO locks
           (normalized_path, owner_agent, run_id, token, lock_mode, expires_at, created_at, cwd, task)
         SELECT normalized_path, owner_agent, run_id, token, lock_mode, expires_at, created_at, cwd, task
         FROM locks_legacy_single_path;
         DROP TABLE locks_legacy_single_path;
         COMMIT;",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fixture() -> (String, Connection) {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("bridge-schema-{suffix}.sqlite"));
        let path_string = path.to_string_lossy().into_owned();
        let db = Connection::open(&path_string).unwrap();
        (path_string, db)
    }

    fn columns(db: &Connection, table: &str) -> Vec<String> {
        db.prepare(&format!("PRAGMA table_info({table})"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    #[test]
    fn schema_is_created_and_idempotent() {
        let (path, db) = fixture();
        assert_eq!(apply_inner(&path).unwrap(), ());
        assert_eq!(apply_inner(&path).unwrap(), ());
        let tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(Result::unwrap)
            .collect::<Vec<_>>();
        for table in [
            "locks",
            "runs",
            "changed_files",
            "opencode_jobs",
            "opencode_pipelines",
            "bridge_instances",
            "opencode_direct_runs",
            "queue_job_locks",
            "opencode_pipeline_children",
            "integration_operations",
            "integration_operation_files",
            "consumed_integration_previews",
            "worktree_artifacts",
            "integration_worktree_cleanup",
        ] {
            assert!(tables.iter().any(|name| name == table), "missing {table}");
        }
        let lock_columns = columns(&db, "locks");
        assert!(lock_columns.contains(&"edits_checkout".into()));
        assert!(columns(&db, "opencode_direct_runs").contains(&"result_sealed".into()));
        assert!(columns(&db, "opencode_pipelines").contains(&"queue_mode".into()));
        assert!(
            columns(&db, "integration_operation_files").contains(&"pre_index_entry_sha256".into())
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn legacy_single_key_lock_table_is_migrated() {
        let (path, db) = fixture();
        db.execute_batch(
            "CREATE TABLE locks (
               normalized_path TEXT PRIMARY KEY,
               owner_agent TEXT NOT NULL,
               run_id TEXT NOT NULL,
               token TEXT NOT NULL,
               lock_mode TEXT NOT NULL,
               expires_at INTEGER NOT NULL,
               created_at INTEGER NOT NULL,
               cwd TEXT,
               task TEXT
             );
             INSERT INTO locks VALUES ('p', 'agent', 'run', 'token', 'write', 1, 2, 'cwd', 'task');",
        )
        .unwrap();
        apply_inner(&path).unwrap();
        let primary = db
            .prepare("PRAGMA table_info(locks)")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
            })
            .unwrap()
            .map(Result::unwrap)
            .filter(|(_, key)| *key > 0)
            .collect::<Vec<_>>();
        assert_eq!(
            primary,
            vec![("normalized_path".into(), 1), ("run_id".into(), 2)]
        );
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM locks", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
