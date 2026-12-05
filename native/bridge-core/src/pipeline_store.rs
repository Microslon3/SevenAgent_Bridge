//! Durable pipeline claims and snapshot transactions.
//!
//! Node keeps the durable summary, encryption and finalization orchestration.
//! This module owns the authoritative read, owner/lease CAS and the
//! `opencode_pipelines` insert/update transaction.

use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PipelineStoreRequest {
    PrepareClaim {
        db_path: String,
        pipeline_id: String,
    },
    CommitClaim {
        db_path: String,
        pipeline_id: String,
        mode: String,
        expected_revision: i64,
        owner_instance_id: String,
        owner_generation: String,
        #[serde(default)]
        renewed_at: String,
        #[serde(default)]
        renewed_lease_expires_at: String,
        #[serde(default)]
        expected_pipeline_lease: String,
        #[serde(default)]
        expected_instance_lease: Option<String>,
        #[serde(default)]
        candidate: Option<Box<ClaimCandidate>>,
    },
    WriteSnapshot {
        db_path: String,
        create: bool,
        #[serde(default)]
        expected_revision: Option<i64>,
        max_bytes: i64,
        snapshot: Box<PipelineSnapshot>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCandidate {
    pub updated_at: String,
    pub record_json: String,
    pub revision: i64,
    pub owner_instance_id: String,
    pub owner_generation: String,
    pub owner_heartbeat_at: String,
    pub owner_lease_expires_at: String,
    #[serde(default)]
    pub queue_mode: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineSnapshot {
    pub pipeline_id: String,
    #[serde(default)]
    pub cwd: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    pub record_json: String,
    pub revision: i64,
    #[serde(default)]
    pub request_encrypted: String,
    #[serde(default)]
    pub details_encrypted: String,
    #[serde(default)]
    pub owner_instance_id: String,
    #[serde(default)]
    pub owner_generation: String,
    #[serde(default)]
    pub owner_heartbeat_at: String,
    #[serde(default)]
    pub owner_lease_expires_at: String,
    #[serde(default)]
    pub expected_child_count: i64,
    #[serde(default)]
    pub batch_state: String,
    #[serde(default)]
    pub cleanup_state: String,
    #[serde(default)]
    pub queue_mode: String,
}

struct PipelineRow {
    status: String,
    revision: i64,
    request_encrypted: Option<String>,
    details_encrypted: Option<String>,
    record_json: String,
    owner_instance_id: String,
    owner_generation: String,
    owner_heartbeat_at: String,
    owner_lease_expires_at: String,
    expected_child_count: i64,
    batch_state: String,
    cleanup_state: String,
    queue_mode: String,
}

impl PipelineRow {
    fn to_json(&self) -> Value {
        json!({
            "status": self.status,
            "revision": self.revision,
            "request_encrypted": self.request_encrypted,
            "details_encrypted": self.details_encrypted,
            "record_json": self.record_json,
            "owner_instance_id": self.owner_instance_id,
            "owner_generation": self.owner_generation,
            "owner_heartbeat_at": self.owner_heartbeat_at,
            "owner_lease_expires_at": self.owner_lease_expires_at,
            "expected_child_count": self.expected_child_count,
            "batch_state": self.batch_state,
            "cleanup_state": self.cleanup_state,
            "queue_mode": self.queue_mode,
        })
    }

    fn authoritative_json(&self) -> Value {
        json!({
            "status": self.status,
            "revision": self.revision,
            "record_json": self.record_json,
            "owner_instance_id": self.owner_instance_id,
            "owner_generation": self.owner_generation,
            "owner_heartbeat_at": self.owner_heartbeat_at,
            "owner_lease_expires_at": self.owner_lease_expires_at,
            "expected_child_count": self.expected_child_count,
            "batch_state": self.batch_state,
            "cleanup_state": self.cleanup_state,
        })
    }
}

pub fn handle(request: PipelineStoreRequest) -> Value {
    match request {
        PipelineStoreRequest::PrepareClaim {
            db_path,
            pipeline_id,
        } => match prepare_claim(&db_path, &pipeline_id) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        PipelineStoreRequest::CommitClaim {
            db_path,
            pipeline_id,
            mode,
            expected_revision,
            owner_instance_id,
            owner_generation,
            renewed_at,
            renewed_lease_expires_at,
            expected_pipeline_lease,
            expected_instance_lease,
            candidate,
        } => match commit_claim(
            &db_path,
            &ClaimExpectation {
                pipeline_id: &pipeline_id,
                mode: &mode,
                expected_revision,
                owner_instance_id: &owner_instance_id,
                owner_generation: &owner_generation,
                renewed_at: &renewed_at,
                renewed_lease_expires_at: &renewed_lease_expires_at,
                expected_pipeline_lease: &expected_pipeline_lease,
                expected_instance_lease: expected_instance_lease.as_deref(),
            },
            candidate.as_deref(),
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        PipelineStoreRequest::WriteSnapshot {
            db_path,
            create,
            expected_revision,
            max_bytes,
            snapshot,
        } => match write_snapshot(&db_path, create, expected_revision, max_bytes, &snapshot) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
    }
}

fn unavailable(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "pipeline_store_unavailable", "error": error.to_string() })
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

fn read_pipeline_row(db: &Connection, pipeline_id: &str) -> rusqlite::Result<Option<PipelineRow>> {
    db.query_row(
        "SELECT status, revision, request_encrypted, details_encrypted, record_json,
                owner_instance_id, owner_generation, owner_heartbeat_at, owner_lease_expires_at,
                expected_child_count, batch_state, cleanup_state, queue_mode
         FROM opencode_pipelines WHERE pipeline_id = ?1",
        [pipeline_id],
        |row| {
            Ok(PipelineRow {
                status: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                revision: row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                request_encrypted: row.get(2)?,
                details_encrypted: row.get(3)?,
                record_json: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                owner_instance_id: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                owner_generation: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
                owner_heartbeat_at: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
                owner_lease_expires_at: row.get::<_, Option<String>>(8)?.unwrap_or_default(),
                expected_child_count: row.get::<_, Option<i64>>(9)?.unwrap_or(0),
                batch_state: row
                    .get::<_, Option<String>>(10)?
                    .unwrap_or_else(|| "unstarted".into()),
                cleanup_state: row
                    .get::<_, Option<String>>(11)?
                    .unwrap_or_else(|| "none".into()),
                queue_mode: row
                    .get::<_, Option<String>>(12)?
                    .unwrap_or_else(|| "legacy".into()),
            })
        },
    )
    .optional()
}

fn prepare_claim(db_path: &str, pipeline_id: &str) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    let Some(row) = read_pipeline_row(&db, pipeline_id)? else {
        return Ok(json!({ "ok": true, "outcome": "missing" }));
    };
    let owner_lease_expires_at: Option<String> = if row.owner_instance_id.is_empty() {
        None
    } else {
        db.query_row(
            "SELECT lease_expires_at FROM bridge_instances WHERE instance_id = ?1",
            [row.owner_instance_id.as_str()],
            |result| result.get(0),
        )
        .optional()?
    };
    Ok(json!({
        "ok": true,
        "outcome": "ready",
        "current": row.to_json(),
        "ownerLeaseExpiresAt": owner_lease_expires_at,
    }))
}

struct ClaimExpectation<'a> {
    pipeline_id: &'a str,
    mode: &'a str,
    expected_revision: i64,
    owner_instance_id: &'a str,
    owner_generation: &'a str,
    renewed_at: &'a str,
    renewed_lease_expires_at: &'a str,
    expected_pipeline_lease: &'a str,
    expected_instance_lease: Option<&'a str>,
}

fn commit_claim(
    db_path: &str,
    expectation: &ClaimExpectation<'_>,
    candidate: Option<&ClaimCandidate>,
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    match expectation.mode {
        "renew" => {
            let changed = tx.execute(
                "UPDATE opencode_pipelines
                 SET owner_heartbeat_at = ?1, owner_lease_expires_at = ?2
                 WHERE pipeline_id = ?3 AND revision = ?4 AND owner_instance_id = ?5 AND owner_generation = ?6",
                params![
                    expectation.renewed_at,
                    expectation.renewed_lease_expires_at,
                    expectation.pipeline_id,
                    expectation.expected_revision,
                    expectation.owner_instance_id,
                    expectation.owner_generation,
                ],
            )?;
            tx.commit()?;
            Ok(if changed == 1 {
                json!({ "ok": true, "outcome": "renewed" })
            } else {
                json!({ "ok": true, "outcome": "concurrent" })
            })
        }
        "claim" => {
            let Some(candidate) = candidate else {
                return Ok(
                    json!({ "ok": false, "errorType": "pipeline_store_invalid", "error": "claim candidate is required" }),
                );
            };
            let changed = tx.execute(
                "UPDATE opencode_pipelines
                 SET updated_at = ?1, record_json = ?2, revision = ?3, owner_instance_id = ?4,
                     owner_generation = ?5, owner_heartbeat_at = ?6, owner_lease_expires_at = ?7, queue_mode = ?8
                 WHERE pipeline_id = ?9 AND revision = ?10
                   AND owner_instance_id = ?11 AND owner_generation = ?12
                   AND COALESCE(owner_lease_expires_at, '') = ?13
                   AND (SELECT lease_expires_at FROM bridge_instances
                        WHERE instance_id = ?11 AND ?11 <> '') IS ?14",
                params![
                    candidate.updated_at,
                    candidate.record_json,
                    candidate.revision,
                    candidate.owner_instance_id,
                    candidate.owner_generation,
                    candidate.owner_heartbeat_at,
                    candidate.owner_lease_expires_at,
                    if candidate.queue_mode.is_empty() {
                        "sqlite"
                    } else {
                        candidate.queue_mode.as_str()
                    },
                    expectation.pipeline_id,
                    expectation.expected_revision,
                    expectation.owner_instance_id,
                    expectation.owner_generation,
                    expectation.expected_pipeline_lease,
                    expectation.expected_instance_lease,
                ],
            )?;
            tx.commit()?;
            Ok(if changed == 1 {
                json!({ "ok": true, "outcome": "claimed" })
            } else {
                json!({ "ok": true, "outcome": "concurrent" })
            })
        }
        _ => Ok(
            json!({ "ok": false, "errorType": "pipeline_store_invalid", "error": "unknown claim mode" }),
        ),
    }
}

fn state_used_bytes(db: &Connection) -> rusqlite::Result<i64> {
    let page_count: i64 = db.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let free_pages: i64 = db.query_row("PRAGMA freelist_count", [], |row| row.get(0))?;
    let page_size: i64 = db.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    Ok((page_count - free_pages).max(0) * page_size)
}

fn write_snapshot(
    db_path: &str,
    create: bool,
    expected_revision: Option<i64>,
    max_bytes: i64,
    snapshot: &PipelineSnapshot,
) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    if create {
        let used_bytes = state_used_bytes(&db)?;
        if used_bytes >= max_bytes {
            return Ok(json!({
                "ok": false,
                "errorType": "state_capacity_exceeded",
                "error": format!("Project state database reached its configured soft capacity ({used_bytes} projected live bytes). Terminal and cancellation updates remain enabled; prune/archive old state before creating new work."),
                "usedBytes": used_bytes,
                "projectedBytes": used_bytes,
            }));
        }
        let inserted = db.execute(
            "INSERT INTO opencode_pipelines
             (pipeline_id, cwd, status, created_at, updated_at, record_json, revision, request_encrypted, details_encrypted,
              owner_instance_id, owner_generation, owner_heartbeat_at, owner_lease_expires_at,
              expected_child_count, batch_state, cleanup_state, queue_mode)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(pipeline_id) DO NOTHING",
            params![
                snapshot.pipeline_id,
                snapshot.cwd,
                snapshot.status,
                snapshot.created_at,
                snapshot.updated_at,
                snapshot.record_json,
                snapshot.revision,
                option_text(&snapshot.request_encrypted),
                option_text(&snapshot.details_encrypted),
                snapshot.owner_instance_id,
                snapshot.owner_generation,
                snapshot.owner_heartbeat_at,
                snapshot.owner_lease_expires_at,
                snapshot.expected_child_count,
                if snapshot.batch_state.is_empty() {
                    "unstarted"
                } else {
                    snapshot.batch_state.as_str()
                },
                if snapshot.cleanup_state.is_empty() {
                    "none"
                } else {
                    snapshot.cleanup_state.as_str()
                },
                if snapshot.queue_mode.is_empty() {
                    "sqlite"
                } else {
                    snapshot.queue_mode.as_str()
                },
            ],
        )?;
        return Ok(if inserted == 1 {
            json!({ "ok": true, "outcome": "created" })
        } else {
            json!({ "ok": true, "outcome": "concurrent" })
        });
    }
    let expected = expected_revision.unwrap_or(0);
    let updated = db.execute(
        "UPDATE opencode_pipelines
         SET cwd = ?1, status = ?2, created_at = ?3, updated_at = ?4, record_json = ?5, revision = ?6,
             request_encrypted = COALESCE(?7, request_encrypted),
             details_encrypted = COALESCE(?8, details_encrypted),
             owner_instance_id = ?9, owner_generation = ?10, owner_heartbeat_at = ?11, owner_lease_expires_at = ?12,
             expected_child_count = ?13, batch_state = ?14, cleanup_state = ?15, queue_mode = ?16
         WHERE pipeline_id = ?17 AND revision = ?18 AND owner_instance_id = ?19 AND owner_generation = ?20
           AND owner_generation <> ''
           AND EXISTS (
             SELECT 1 FROM bridge_instances
             WHERE instance_id = opencode_pipelines.owner_instance_id AND lease_expires_at > ?21
           )",
        params![
            snapshot.cwd,
            snapshot.status,
            snapshot.created_at,
            snapshot.updated_at,
            snapshot.record_json,
            snapshot.revision,
            option_text(&snapshot.request_encrypted),
            option_text(&snapshot.details_encrypted),
            snapshot.owner_instance_id,
            snapshot.owner_generation,
            snapshot.owner_heartbeat_at,
            snapshot.owner_lease_expires_at,
            snapshot.expected_child_count,
            if snapshot.batch_state.is_empty() {
                "unstarted"
            } else {
                snapshot.batch_state.as_str()
            },
            if snapshot.cleanup_state.is_empty() {
                "none"
            } else {
                snapshot.cleanup_state.as_str()
            },
            if snapshot.queue_mode.is_empty() {
                "sqlite"
            } else {
                snapshot.queue_mode.as_str()
            },
            snapshot.pipeline_id,
            expected,
            snapshot.owner_instance_id,
            snapshot.owner_generation,
            snapshot.updated_at,
        ],
    )?;
    if updated == 1 {
        return Ok(json!({ "ok": true, "outcome": "updated" }));
    }
    let current = read_pipeline_row(&db, &snapshot.pipeline_id)?;
    Ok(json!({
        "ok": true,
        "outcome": "concurrent",
        "current": current.map(|row| row.authoritative_json()).unwrap_or(Value::Null),
    }))
}

fn option_text(value: &str) -> Option<&str> {
    if value.is_empty() { None } else { Some(value) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn fixture() -> (String, Connection) {
        let path = crate::test_paths::unique_temp_path("bridge-pipeline-store", ".sqlite");
        let path_string = path.to_string_lossy().into_owned();
        let db = Connection::open(&path_string).unwrap();
        db.execute_batch(
            "CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
               created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER,
               request_encrypted TEXT, details_encrypted TEXT, owner_instance_id TEXT,
               owner_generation TEXT, owner_heartbeat_at TEXT, owner_lease_expires_at TEXT,
               expected_child_count INTEGER, batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
             INSERT INTO bridge_instances VALUES ('bridge', '2999-01-01T00:00:00.000Z');",
        )
        .unwrap();
        (path_string, db)
    }

    fn snapshot() -> PipelineSnapshot {
        PipelineSnapshot {
            pipeline_id: "pipe".into(),
            cwd: "root".into(),
            status: "planned".into(),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
            record_json: r#"{"pipelineId":"pipe","status":"planned","revision":1}"#.into(),
            revision: 1,
            request_encrypted: "request".into(),
            details_encrypted: "details".into(),
            owner_instance_id: "bridge".into(),
            owner_generation: "gen".into(),
            owner_heartbeat_at: "2026-01-01T00:00:00.000Z".into(),
            owner_lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
            expected_child_count: 0,
            batch_state: "unstarted".into(),
            cleanup_state: "none".into(),
            queue_mode: "sqlite".into(),
        }
    }

    #[test]
    fn snapshot_create_update_and_conflict_are_fenced() {
        let (path, db) = fixture();
        let created = write_snapshot(&path, true, None, i64::MAX, &snapshot()).unwrap();
        assert_eq!(created["outcome"], "created");
        let duplicate = write_snapshot(&path, true, None, i64::MAX, &snapshot()).unwrap();
        assert_eq!(duplicate["outcome"], "concurrent");
        let mut next = snapshot();
        next.status = "running".into();
        next.revision = 2;
        next.record_json = r#"{"pipelineId":"pipe","status":"running","revision":2}"#.into();
        assert_eq!(
            write_snapshot(&path, false, Some(1), i64::MAX, &next).unwrap()["outcome"],
            "updated"
        );
        assert_eq!(
            write_snapshot(&path, false, Some(1), i64::MAX, &next).unwrap()["outcome"],
            "concurrent"
        );
        let capacity = write_snapshot(&path, true, None, 1, &snapshot()).unwrap();
        assert_eq!(capacity["errorType"], "state_capacity_exceeded");
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn claim_prepare_and_commit_cover_renew_claim_and_concurrency() {
        let (path, db) = fixture();
        db.execute_batch(
            "INSERT INTO opencode_pipelines VALUES ('pipe', 'root', 'planned',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
               '{\"pipelineId\":\"pipe\",\"status\":\"planned\",\"revision\":2}', 2,
               'request', NULL, 'bridge', 'gen', '2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z', 0, 'unstarted', 'none', 'sqlite');",
        )
        .unwrap();
        let prepared = prepare_claim(&path, "pipe").unwrap();
        assert_eq!(prepared["outcome"], "ready");
        assert_eq!(prepared["current"]["revision"], 2);
        assert_eq!(prepared["ownerLeaseExpiresAt"], "2999-01-01T00:00:00.000Z");
        let renewed = commit_claim(
            &path,
            &ClaimExpectation {
                pipeline_id: "pipe",
                mode: "renew",
                expected_revision: 2,
                owner_instance_id: "bridge",
                owner_generation: "gen",
                renewed_at: "2026-01-01T00:00:05.000Z",
                renewed_lease_expires_at: "2999-01-01T00:00:00.000Z",
                expected_pipeline_lease: "",
                expected_instance_lease: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(renewed["outcome"], "renewed");
        let candidate = ClaimCandidate {
            updated_at: "2026-01-01T00:00:05.000Z".into(),
            record_json: r#"{"pipelineId":"pipe","status":"planned","revision":3}"#.into(),
            revision: 3,
            owner_instance_id: "bridge".into(),
            owner_generation: "new-gen".into(),
            owner_heartbeat_at: "2026-01-01T00:00:05.000Z".into(),
            owner_lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
            queue_mode: "sqlite".into(),
        };
        let claimed = commit_claim(
            &path,
            &ClaimExpectation {
                pipeline_id: "pipe",
                mode: "claim",
                expected_revision: 2,
                owner_instance_id: "bridge",
                owner_generation: "gen",
                renewed_at: "",
                renewed_lease_expires_at: "",
                expected_pipeline_lease: "2999-01-01T00:00:00.000Z",
                expected_instance_lease: Some("2999-01-01T00:00:00.000Z"),
            },
            Some(&candidate),
        )
        .unwrap();
        assert_eq!(claimed["outcome"], "claimed");
        let concurrent = commit_claim(
            &path,
            &ClaimExpectation {
                pipeline_id: "pipe",
                mode: "claim",
                expected_revision: 2,
                owner_instance_id: "bridge",
                owner_generation: "gen",
                renewed_at: "",
                renewed_lease_expires_at: "",
                expected_pipeline_lease: "2999-01-01T00:00:00.000Z",
                expected_instance_lease: Some("2999-01-01T00:00:00.000Z"),
            },
            Some(&candidate),
        )
        .unwrap();
        assert_eq!(concurrent["outcome"], "concurrent");
        assert_eq!(
            prepare_claim(&path, "missing").unwrap()["outcome"],
            "missing"
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }
}
