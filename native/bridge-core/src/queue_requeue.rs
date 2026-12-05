//! SQLite terminal-row transactions for retry requeue decisions.
//!
//! The encrypted request, queue admission and worktree cleanup stay in Node.
//! This module owns the revision-CAS writes on `opencode_jobs`: marking an
//! original row requeued and patching its terminal summary.

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::time::Duration;

const DEFAULT_TERMINAL_STATUSES: &[&str] = &[
    "completed",
    "failed",
    "cancelled",
    "interrupted",
    "not_resumable",
];
const FINAL_ACTIONS: &[&str] = &[
    "requeued",
    "gave_up",
    "none",
    "not_eligible",
    "resume_disabled",
];

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum QueueRequeueRequest {
    MarkRequeued {
        db_path: String,
        job_id: String,
        new_job_id: String,
        now: String,
        #[serde(default)]
        terminal_statuses: Vec<String>,
    },
    PatchTerminal {
        db_path: String,
        job_id: String,
        #[serde(default)]
        fields: Value,
        predicate: String,
        now: String,
        #[serde(default)]
        terminal_statuses: Vec<String>,
    },
    ReadTerminal {
        db_path: String,
        job_id: String,
        #[serde(default)]
        terminal_statuses: Vec<String>,
    },
    Admit {
        db_path: String,
        record: Box<AdmittedQueueRecord>,
        request_fingerprint: String,
        updated_at: String,
        max_bytes: i64,
    },
    PrepareUpdate {
        db_path: String,
        job_id: String,
        attempted_revision: i64,
        owner_generation: String,
        bridge_instance_id: String,
    },
    CommitUpdate {
        db_path: String,
        job_id: String,
        expected_status: String,
        expected_revision: i64,
        owner_generation: String,
        bridge_instance_id: String,
        update_at: String,
        record: Box<UpdateQueueRecord>,
    },
    PrepareTerminal {
        db_path: String,
        job_id: String,
        attempted_revision: i64,
        owner_generation: String,
        bridge_instance_id: String,
    },
    CommitTerminal {
        db_path: String,
        job_id: String,
        attempted_revision: i64,
        #[serde(default)]
        observed_revision: Option<i64>,
        attempted_owner_generation: String,
        bridge_instance_id: String,
        defer_cancellation_envelope: bool,
        has_cancellation_envelope: bool,
        update_at: String,
        pre_exec: Box<TerminalQueueRecord>,
        active: Box<TerminalQueueRecord>,
        cancelled: Box<TerminalQueueRecord>,
        result_encrypted: Option<String>,
        cancellation_result_encrypted: Option<String>,
    },
    ActivatePipelineBatch {
        db_path: String,
        bridge_instance_id: String,
        pipeline_id: String,
        expected_revision: i64,
        owner_generation: String,
        max_bytes: i64,
        incoming_bytes: i64,
        commit_at: String,
        commit_lease_expires_at: String,
        candidate: Box<PipelineCandidate>,
        children: Vec<PipelineChild>,
    },
}

/// The running pipeline candidate. Node builds the sanitized durable summary
/// and encrypts the private details.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineCandidate {
    pub record_json: String,
    pub details_encrypted: String,
    pub revision: i64,
    #[serde(default)]
    pub expected_child_count: i64,
    #[serde(default)]
    pub cleanup_state: String,
}

/// One pipeline child after validation and encryption. Node provides the held
/// and pending durable summaries.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineChild {
    pub job_id: String,
    #[serde(default)]
    pub cwd: String,
    pub agent: String,
    pub mode: String,
    pub created_at: String,
    #[serde(default)]
    pub owner_instance_id: String,
    #[serde(default)]
    pub owner_process_id: i64,
    #[serde(default)]
    pub owner_generation: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    pub request_encrypted: String,
    pub result_encrypted: String,
    pub held_record_json: String,
    pub pending_record_json: String,
}

/// One terminal candidate prepared by Node. The durable summary and the
/// cancellation envelope are already produced by Node.
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TerminalQueueRecord {
    pub status: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub finished_at: String,
    pub record_json: String,
    #[serde(default)]
    pub heartbeat_at: String,
    #[serde(default)]
    pub lease_expires_at: String,
    #[serde(default)]
    pub child_process_id: i64,
    #[serde(default)]
    pub child_process_started_at: String,
}

/// The existing-row update payload. Node builds `record_json` from its
/// sanitized durable summary; Rust performs the owner/revision/lease CAS.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateQueueRecord {
    #[serde(default)]
    pub cwd: String,
    pub status: String,
    pub agent: String,
    pub mode: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub finished_at: String,
    pub record_json: String,
    #[serde(default)]
    pub owner_instance_id: String,
    #[serde(default)]
    pub owner_process_id: i64,
    #[serde(default)]
    pub owner_generation: String,
    #[serde(default)]
    pub heartbeat_at: String,
    #[serde(default)]
    pub lease_expires_at: String,
    #[serde(default)]
    pub cancellation_requested_at: String,
    #[serde(default)]
    pub child_process_id: i64,
    #[serde(default)]
    pub child_process_started_at: String,
    #[serde(default)]
    pub result_encrypted: Option<String>,
}

/// A new queue row prepared and sanitized by Node. The encrypted request is
/// opaque; Rust only stores it in the admission transaction.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmittedQueueRecord {
    pub job_id: String,
    #[serde(default)]
    pub cwd: String,
    pub status: String,
    pub agent: String,
    pub mode: String,
    pub created_at: String,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub finished_at: String,
    pub record_json: String,
    #[serde(default)]
    pub owner_instance_id: String,
    #[serde(default)]
    pub owner_process_id: i64,
    #[serde(default)]
    pub owner_generation: String,
    #[serde(default)]
    pub heartbeat_at: String,
    #[serde(default)]
    pub lease_expires_at: String,
    #[serde(default)]
    pub cancellation_requested_at: String,
    #[serde(default)]
    pub child_process_id: i64,
    #[serde(default)]
    pub child_process_started_at: String,
    #[serde(default)]
    pub revision: i64,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub request_encrypted: Option<String>,
    #[serde(default)]
    pub result_encrypted: Option<String>,
}

/// Apply one terminal requeue request.
pub fn handle(request: QueueRequeueRequest) -> Value {
    match request {
        QueueRequeueRequest::MarkRequeued {
            db_path,
            job_id,
            new_job_id,
            now,
            terminal_statuses,
        } => match mark_requeued(&db_path, &job_id, &new_job_id, &now, &terminal_statuses) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::PatchTerminal {
            db_path,
            job_id,
            fields,
            predicate,
            now,
            terminal_statuses,
        } => match patch_terminal(
            &db_path,
            &job_id,
            &fields,
            &predicate,
            &now,
            &terminal_statuses,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::ReadTerminal {
            db_path,
            job_id,
            terminal_statuses,
        } => match read_terminal(&db_path, &job_id, &terminal_statuses) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::Admit {
            db_path,
            record,
            request_fingerprint,
            updated_at,
            max_bytes,
        } => match admit_record(
            &db_path,
            &record,
            &request_fingerprint,
            &updated_at,
            max_bytes,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::PrepareUpdate {
            db_path,
            job_id,
            attempted_revision,
            owner_generation,
            bridge_instance_id,
        } => match prepare_update(
            &db_path,
            &job_id,
            attempted_revision,
            &owner_generation,
            &bridge_instance_id,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::CommitUpdate {
            db_path,
            job_id,
            expected_status,
            expected_revision,
            owner_generation,
            bridge_instance_id,
            update_at,
            record,
        } => match commit_update(
            &db_path,
            &UpdateExpectation {
                job_id: &job_id,
                expected_status: &expected_status,
                expected_revision,
                owner_generation: &owner_generation,
                bridge_instance_id: &bridge_instance_id,
                update_at: &update_at,
            },
            &record,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::PrepareTerminal {
            db_path,
            job_id,
            attempted_revision,
            owner_generation,
            bridge_instance_id,
        } => match prepare_terminal(
            &db_path,
            &job_id,
            attempted_revision,
            &owner_generation,
            &bridge_instance_id,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::CommitTerminal {
            db_path,
            job_id,
            attempted_revision,
            observed_revision,
            attempted_owner_generation,
            bridge_instance_id,
            defer_cancellation_envelope,
            has_cancellation_envelope,
            update_at,
            pre_exec,
            active,
            cancelled,
            result_encrypted,
            cancellation_result_encrypted,
        } => match commit_terminal(
            &db_path,
            &TerminalExpectation {
                job_id: &job_id,
                attempted_revision,
                observed_revision,
                attempted_owner_generation: &attempted_owner_generation,
                bridge_instance_id: &bridge_instance_id,
                defer_cancellation_envelope,
                has_cancellation_envelope,
                update_at: &update_at,
            },
            &pre_exec,
            &active,
            &cancelled,
            result_encrypted
                .as_deref()
                .filter(|value| !value.is_empty()),
            cancellation_result_encrypted
                .as_deref()
                .filter(|value| !value.is_empty()),
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        QueueRequeueRequest::ActivatePipelineBatch {
            db_path,
            bridge_instance_id,
            pipeline_id,
            expected_revision,
            owner_generation,
            max_bytes,
            incoming_bytes,
            commit_at,
            commit_lease_expires_at,
            candidate,
            children,
        } => activate_pipeline_batch(
            &db_path,
            &PipelineBatchExpectation {
                bridge_instance_id: &bridge_instance_id,
                pipeline_id: &pipeline_id,
                expected_revision,
                owner_generation: &owner_generation,
                max_bytes,
                incoming_bytes,
                commit_at: &commit_at,
                commit_lease_expires_at: &commit_lease_expires_at,
            },
            &candidate,
            &children,
        ),
    }
}

fn unavailable(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "queue_requeue_unavailable", "error": error.to_string() })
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

fn terminal_statuses(values: &[String]) -> Vec<&str> {
    if values.is_empty() {
        DEFAULT_TERMINAL_STATUSES.to_vec()
    } else {
        values.iter().map(String::as_str).collect()
    }
}

fn read_row(db: &Connection, job_id: &str) -> rusqlite::Result<Option<(String, i64, String)>> {
    db.query_row(
        "SELECT status, revision, record_json FROM opencode_jobs WHERE job_id = ?",
        params![job_id],
        |row| {
            Ok((
                row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                row.get::<_, Option<String>>(2)?
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "{}".into()),
            ))
        },
    )
    .optional()
}

fn encode(value: &Value) -> rusqlite::Result<String> {
    serde_json::to_string(value)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

fn parse_summary(raw: &str) -> Option<Map<String, Value>> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|value| value.as_object().cloned())
}

fn is_terminal(status: &str, statuses: &[&str]) -> bool {
    statuses.contains(&status)
}

fn truthy(map: &Map<String, Value>, key: &str) -> bool {
    match map.get(key) {
        Some(Value::Null) | None => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::Array(value)) => !value.is_empty(),
        Some(Value::Object(_)) => true,
    }
}

fn summary_value(summary: &Map<String, Value>) -> Value {
    Value::Object(summary.clone())
}

fn mark_requeued(
    db_path: &str,
    job_id: &str,
    new_job_id: &str,
    now: &str,
    terminal: &[String],
) -> rusqlite::Result<Value> {
    let statuses = terminal_statuses(terminal);
    let db = open_db(db_path)?;
    for _ in 0..5 {
        let Some((status, revision, raw)) = read_row(&db, job_id)? else {
            return Ok(
                json!({ "ok": true, "marked": false, "reason": "the original is no longer a terminal job" }),
            );
        };
        if !is_terminal(&status, &statuses) {
            return Ok(
                json!({ "ok": true, "marked": false, "reason": "the original is no longer a terminal job" }),
            );
        }
        let Some(mut summary) = parse_summary(&raw) else {
            return Ok(
                json!({ "ok": true, "marked": false, "reason": "the original record is unreadable" }),
            );
        };
        if let Some(existing) = summary
            .get("requeuedAs")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            if existing != new_job_id {
                return Ok(
                    json!({ "ok": true, "marked": false, "reason": format!("already requeued as {existing}"), "requeuedAs": existing }),
                );
            }
            if summary.get("retryDecisionOutcome").and_then(Value::as_str) == Some("requeued")
                && !truthy(&summary, "retryDecisionPendingAt")
            {
                return Ok(json!({ "ok": true, "marked": true }));
            }
        }
        summary.insert("requeuedAs".into(), Value::String(new_job_id.to_owned()));
        summary.insert("requeuedAt".into(), Value::String(now.to_owned()));
        summary.insert(
            "retryDecisionPendingAt".into(),
            Value::String(String::new()),
        );
        summary.insert("retryDeferredAt".into(), Value::String(String::new()));
        summary.insert(
            "retryDecisionOutcome".into(),
            Value::String("requeued".into()),
        );
        summary.insert("retryDecisionAt".into(), Value::String(now.to_owned()));
        summary.insert("revision".into(), Value::from(revision + 1));
        let changed = db.execute(
            "UPDATE opencode_jobs SET record_json = ?, updated_at = ?, revision = revision + 1
             WHERE job_id = ? AND revision = ? AND status = ?",
            params![
                encode(&summary_value(&summary))?,
                now,
                job_id,
                revision,
                status
            ],
        )?;
        if changed == 1 {
            return Ok(json!({ "ok": true, "marked": true }));
        }
    }
    Ok(json!({ "ok": true, "marked": false, "reason": "the original record kept changing" }))
}

fn predicate_matches(predicate: &str, status: &str, summary: &Map<String, Value>) -> bool {
    match predicate {
        "never" => false,
        "retrySettle" => {
            matches!(status, "failed" | "interrupted")
                && !truthy(summary, "parentJobId")
                && !truthy(summary, "cancellationRequested")
                && !truthy(summary, "cancellationRequestedAt")
                && !truthy(summary, "requeuedAs")
                && summary.get("completionOutcome").and_then(Value::as_str) != Some("gave_up")
                && !summary
                    .get("retryDecisionOutcome")
                    .and_then(Value::as_str)
                    .is_some_and(|value| FINAL_ACTIONS.contains(&value))
        }
        "notRequeued" => {
            !truthy(summary, "requeuedAs")
                && !summary
                    .get("retryDecisionOutcome")
                    .and_then(Value::as_str)
                    .is_some_and(|value| FINAL_ACTIONS.contains(&value))
        }
        _ => false,
    }
}

fn patch_terminal(
    db_path: &str,
    job_id: &str,
    fields: &Value,
    predicate: &str,
    now: &str,
    terminal: &[String],
) -> rusqlite::Result<Value> {
    let statuses = terminal_statuses(terminal);
    let fields = fields.as_object().cloned().unwrap_or_default();
    let db = open_db(db_path)?;
    for _ in 0..5 {
        let Some((status, revision, raw)) = read_row(&db, job_id)? else {
            return Ok(
                json!({ "ok": true, "patched": false, "reason": "the job is not terminal" }),
            );
        };
        if !is_terminal(&status, &statuses) {
            return Ok(
                json!({ "ok": true, "patched": false, "reason": "the job is not terminal" }),
            );
        }
        let Some(mut summary) = parse_summary(&raw) else {
            return Ok(
                json!({ "ok": true, "patched": false, "reason": "the record is unreadable" }),
            );
        };
        if !predicate_matches(predicate, &status, &summary) {
            return Ok(json!({
                "ok": true,
                "patched": false,
                "reason": "condition",
                "summary": summary_value(&summary),
            }));
        }
        for (key, value) in &fields {
            summary.insert(key.clone(), value.clone());
        }
        summary.insert("revision".into(), Value::from(revision + 1));
        let changed = db.execute(
            "UPDATE opencode_jobs SET record_json = ?, updated_at = ?, revision = revision + 1
             WHERE job_id = ? AND revision = ? AND status = ?",
            params![
                encode(&summary_value(&summary))?,
                now,
                job_id,
                revision,
                status
            ],
        )?;
        if changed == 1 {
            return Ok(json!({ "ok": true, "patched": true }));
        }
    }
    Ok(json!({ "ok": true, "patched": false, "reason": "the record kept changing" }))
}

fn read_terminal(db_path: &str, job_id: &str, terminal: &[String]) -> rusqlite::Result<Value> {
    let statuses = terminal_statuses(terminal);
    let db = open_db(db_path)?;
    let Some((status, revision, raw)) = read_row(&db, job_id)? else {
        return Ok(json!({ "ok": true, "found": false }));
    };
    if !is_terminal(&status, &statuses) {
        return Ok(json!({ "ok": true, "found": false }));
    }
    let summary = parse_summary(&raw).unwrap_or_default();
    Ok(json!({
        "ok": true,
        "found": true,
        "status": status,
        "revision": revision,
        "summary": summary_value(&summary),
    }))
}

fn state_used_bytes(db: &Connection) -> rusqlite::Result<i64> {
    let page_count: i64 = db.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let free_pages: i64 = db.query_row("PRAGMA freelist_count", [], |row| row.get(0))?;
    let page_size: i64 = db.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    Ok((page_count - free_pages).max(0) * page_size)
}

fn capacity_outcome(used_bytes: i64, max_bytes: i64) -> Value {
    json!({
        "ok": true,
        "outcome": "capacity",
        "errorType": "state_capacity_exceeded",
        "error": format!("Project state database reached its configured soft capacity ({used_bytes} projected live bytes). Terminal and cancellation updates remain enabled; prune/archive old state before creating new work."),
        "usedBytes": used_bytes,
        "projectedBytes": used_bytes,
        "maxBytes": max_bytes,
    })
}

fn admit_record(
    db_path: &str,
    record: &AdmittedQueueRecord,
    request_fingerprint: &str,
    updated_at: &str,
    max_bytes: i64,
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM opencode_jobs WHERE job_id = ?1",
            [record.job_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_some() {
        tx.rollback()?;
        return Ok(json!({ "ok": true, "outcome": "existing" }));
    }
    if let Some(key) = record
        .idempotency_key
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT job_id, record_json FROM opencode_jobs WHERE idempotency_key = ?1",
                [key],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    ))
                },
            )
            .optional()?;
        if let Some((job_id, raw)) = existing {
            let snapshot = parse_summary(&raw).unwrap_or_default();
            let fingerprint = snapshot
                .get("requestFingerprint")
                .and_then(Value::as_str)
                .unwrap_or("");
            tx.rollback()?;
            if fingerprint.is_empty() || fingerprint != request_fingerprint {
                return Ok(json!({
                    "ok": true,
                    "outcome": "idempotencyConflict",
                    "jobId": job_id,
                }));
            }
            return Ok(json!({
                "ok": true,
                "outcome": "deduplicated",
                "jobId": job_id,
            }));
        }
    }
    let used_bytes = state_used_bytes(&tx)?;
    if used_bytes >= max_bytes {
        tx.rollback()?;
        return Ok(capacity_outcome(used_bytes, max_bytes));
    }
    tx.execute(
        "INSERT INTO opencode_jobs
        (job_id, cwd, status, agent, mode, created_at, started_at, finished_at, record_json,
         owner_instance_id, owner_process_id, owner_generation, updated_at, heartbeat_at, lease_expires_at,
         cancellation_requested_at, child_process_id, child_process_started_at, revision, idempotency_key,
         request_encrypted, result_encrypted)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
        params![
            record.job_id.as_str(),
            record.cwd.as_str(),
            record.status.as_str(),
            record.agent.as_str(),
            record.mode.as_str(),
            record.created_at.as_str(),
            record.started_at.as_str(),
            record.finished_at.as_str(),
            record.record_json.as_str(),
            record.owner_instance_id.as_str(),
            record.owner_process_id,
            record.owner_generation.as_str(),
            updated_at,
            record.heartbeat_at.as_str(),
            record.lease_expires_at.as_str(),
            record.cancellation_requested_at.as_str(),
            record.child_process_id,
            record.child_process_started_at.as_str(),
            record.revision,
            record.idempotency_key.as_deref().filter(|value| !value.is_empty()),
            record.request_encrypted.as_deref().filter(|value| !value.is_empty()),
            record.result_encrypted.as_deref().filter(|value| !value.is_empty()),
        ],
    )?;
    tx.commit()?;
    let revision = record.revision;
    Ok(json!({
        "ok": true,
        "outcome": "inserted",
        "status": record.status.as_str(),
        "revision": revision,
    }))
}

#[derive(Debug)]
struct UpdateRow {
    status: String,
    started_at: String,
    finished_at: String,
    owner_instance_id: String,
    owner_process_id: i64,
    owner_generation: String,
    heartbeat_at: String,
    lease_expires_at: String,
    cancellation_requested_at: String,
    child_process_id: i64,
    child_process_started_at: String,
    revision: i64,
    idempotency_key: Option<String>,
    request_encrypted: Option<String>,
    record_json: String,
}

impl UpdateRow {
    fn to_json(&self) -> Value {
        json!({
            "status": self.status,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "owner_instance_id": self.owner_instance_id,
            "owner_process_id": self.owner_process_id,
            "owner_generation": self.owner_generation,
            "heartbeat_at": self.heartbeat_at,
            "lease_expires_at": self.lease_expires_at,
            "cancellation_requested_at": self.cancellation_requested_at,
            "child_process_id": self.child_process_id,
            "child_process_started_at": self.child_process_started_at,
            "revision": self.revision,
            "idempotency_key": self.idempotency_key,
            "request_encrypted": self.request_encrypted,
            "record_json": self.record_json,
        })
    }
}

fn read_update_row(db: &Connection, job_id: &str) -> rusqlite::Result<Option<UpdateRow>> {
    db.query_row(
        "SELECT status, started_at, finished_at, owner_instance_id, owner_process_id, owner_generation,
                heartbeat_at, lease_expires_at, cancellation_requested_at, child_process_id,
                child_process_started_at, revision, idempotency_key, request_encrypted, record_json
         FROM opencode_jobs WHERE job_id = ?1",
        [job_id],
        |row| {
            Ok(UpdateRow {
                status: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                started_at: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                finished_at: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                owner_instance_id: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                owner_process_id: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                owner_generation: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                heartbeat_at: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
                lease_expires_at: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
                cancellation_requested_at: row.get::<_, Option<String>>(8)?.unwrap_or_default(),
                child_process_id: row.get::<_, Option<i64>>(9)?.unwrap_or(0),
                child_process_started_at: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
                revision: row.get::<_, Option<i64>>(11)?.unwrap_or(0),
                idempotency_key: row.get(12)?,
                request_encrypted: row.get(13)?,
                record_json: row.get::<_, Option<String>>(14)?.unwrap_or_default(),
            })
        },
    )
    .optional()
}

fn summary_revision(summary: &Map<String, Value>) -> f64 {
    match summary.get("revision") {
        Some(Value::Number(value)) => value.as_f64().unwrap_or(-1.0),
        Some(Value::String(value)) => value.parse().unwrap_or(-1.0),
        _ => -1.0,
    }
}

fn prepare_update(
    db_path: &str,
    job_id: &str,
    attempted_revision: i64,
    owner_generation: &str,
    bridge_instance_id: &str,
) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    let Some(current) = read_update_row(&db, job_id)? else {
        return Ok(json!({ "ok": true, "outcome": "missing" }));
    };
    let same_owner = current.owner_instance_id == bridge_instance_id
        && current.owner_generation == owner_generation
        && !owner_generation.is_empty();
    let current_terminal = matches!(
        current.status.as_str(),
        "completed" | "failed" | "cancelled" | "interrupted" | "not_resumable"
    );
    let summary = parse_summary(&current.record_json).unwrap_or_default();
    let summary_revision = summary_revision(&summary);
    let summary_status = summary.get("status").and_then(Value::as_str).unwrap_or("");
    let heartbeat_only = same_owner
        && current.revision > attempted_revision
        && summary_revision >= 0.0
        && summary_revision <= attempted_revision as f64
        && summary_status == current.status;
    if current_terminal
        || !same_owner
        || (current.revision != attempted_revision && !heartbeat_only)
    {
        return Ok(json!({
            "ok": true,
            "outcome": "notPersisted",
            "current": current.to_json(),
        }));
    }
    Ok(json!({
        "ok": true,
        "outcome": "ready",
        "heartbeatOnly": heartbeat_only,
        "current": current.to_json(),
    }))
}

struct UpdateExpectation<'a> {
    job_id: &'a str,
    expected_status: &'a str,
    expected_revision: i64,
    owner_generation: &'a str,
    bridge_instance_id: &'a str,
    update_at: &'a str,
}

fn commit_update(
    db_path: &str,
    expectation: &UpdateExpectation<'_>,
    record: &UpdateQueueRecord,
) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    let result_encrypted = record
        .result_encrypted
        .as_deref()
        .filter(|value| !value.is_empty());
    let changed = db.execute(
        "UPDATE opencode_jobs
         SET cwd = ?, status = ?, agent = ?, mode = ?, started_at = ?, finished_at = ?, record_json = ?,
             owner_instance_id = ?, owner_process_id = ?, owner_generation = ?, updated_at = ?, heartbeat_at = ?, lease_expires_at = ?,
             cancellation_requested_at = CASE
               WHEN cancellation_requested_at IS NULL OR cancellation_requested_at = '' THEN ?
               ELSE cancellation_requested_at
             END,
             child_process_id = ?, child_process_started_at = ?, result_encrypted = ?, revision = revision + 1
         WHERE job_id = ? AND status = ? AND revision = ?
           AND owner_instance_id = ? AND owner_generation = ? AND owner_generation <> ''
           AND lease_expires_at > ?
           AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
           AND EXISTS (
             SELECT 1 FROM bridge_instances
             WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > ?
           )",
        params![
            record.cwd.as_str(),
            record.status.as_str(),
            record.agent.as_str(),
            record.mode.as_str(),
            record.started_at.as_str(),
            record.finished_at.as_str(),
            record.record_json.as_str(),
            record.owner_instance_id.as_str(),
            record.owner_process_id,
            record.owner_generation.as_str(),
            expectation.update_at,
            record.heartbeat_at.as_str(),
            record.lease_expires_at.as_str(),
            record.cancellation_requested_at.as_str(),
            record.child_process_id,
            record.child_process_started_at.as_str(),
            result_encrypted,
            expectation.job_id,
            expectation.expected_status,
            expectation.expected_revision,
            expectation.bridge_instance_id,
            expectation.owner_generation,
            expectation.update_at,
            expectation.update_at,
        ],
    )?;
    if changed == 1 {
        return Ok(json!({ "ok": true, "outcome": "updated" }));
    }
    let current = read_update_row(&db, expectation.job_id)?;
    Ok(json!({
        "ok": true,
        "outcome": "lost",
        "current": current.map(|row| row.to_json()).unwrap_or(Value::Null),
    }))
}

struct TerminalExpectation<'a> {
    job_id: &'a str,
    attempted_revision: i64,
    observed_revision: Option<i64>,
    attempted_owner_generation: &'a str,
    bridge_instance_id: &'a str,
    defer_cancellation_envelope: bool,
    has_cancellation_envelope: bool,
    update_at: &'a str,
}

fn heartbeat_only_advance(
    current: &UpdateRow,
    attempted_revision: i64,
    owner_generation: &str,
    bridge_instance_id: &str,
) -> bool {
    let same_owner = current.owner_instance_id == bridge_instance_id
        && current.owner_generation == owner_generation
        && !owner_generation.is_empty();
    if !same_owner || current.revision <= attempted_revision {
        return false;
    }
    let summary = parse_summary(&current.record_json).unwrap_or_default();
    let summary_revision = summary_revision(&summary);
    let summary_status = summary.get("status").and_then(Value::as_str).unwrap_or("");
    summary_revision >= 0.0
        && summary_revision <= attempted_revision as f64
        && summary_status == current.status
}

fn prepare_terminal(
    db_path: &str,
    job_id: &str,
    attempted_revision: i64,
    owner_generation: &str,
    bridge_instance_id: &str,
) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    let Some(current) = read_update_row(&db, job_id)? else {
        return Ok(json!({ "ok": true, "outcome": "missing" }));
    };
    let heartbeat_only = heartbeat_only_advance(
        &current,
        attempted_revision,
        owner_generation,
        bridge_instance_id,
    );
    let effective_revision = if heartbeat_only {
        current.revision
    } else {
        attempted_revision
    };
    Ok(json!({
        "ok": true,
        "outcome": "ready",
        "attemptedRevision": effective_revision,
        "heartbeatOnly": heartbeat_only,
        "current": current.to_json(),
    }))
}

fn terminal_owner_matches(
    current: &UpdateRow,
    attempted_owner_generation: &str,
    bridge_instance_id: &str,
) -> bool {
    current.owner_instance_id == bridge_instance_id
        && current.owner_generation == attempted_owner_generation
        && !attempted_owner_generation.is_empty()
}

fn propagate_pipeline_terminal(
    db: &Connection,
    child_job_id: &str,
    terminal_status: &str,
    at: &str,
) -> rusqlite::Result<Value> {
    let pipeline_id: Option<String> = db
        .query_row(
            "SELECT pipeline_id FROM opencode_pipeline_children WHERE job_id = ?1",
            [child_job_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(pipeline_id) = pipeline_id else {
        return Ok(Value::Null);
    };
    let parent_status: Option<String> = db
        .query_row(
            "SELECT status FROM opencode_pipelines WHERE pipeline_id = ?1",
            [pipeline_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
    if !matches!(parent_status.as_deref(), Some("planned" | "running")) {
        return Ok(json!({
            "pipelineId": pipeline_id,
            "terminalStatus": terminal_status,
            "parentStatus": parent_status.unwrap_or_else(|| "missing".into()),
            "allChildrenTerminal": false,
        }));
    }
    let (failed_count, cancelled_count, active_count): (i64, i64, i64) = db.query_row(
        "SELECT
           COALESCE(SUM(CASE WHEN job.status IN ('failed', 'interrupted', 'not_resumable') THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN job.status = 'cancelled' THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN job.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted', 'not_resumable') THEN 1 ELSE 0 END), 0)
         FROM opencode_pipeline_children AS relation
         JOIN opencode_jobs AS job ON job.job_id = relation.job_id
         WHERE relation.pipeline_id = ?1",
        [pipeline_id.as_str()],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let parent_status = if failed_count > 0 {
        "failed"
    } else if cancelled_count > 0 {
        "cancelled"
    } else {
        ""
    };
    if !parent_status.is_empty() {
        db.execute(
            "UPDATE opencode_jobs
             SET status = 'cancelled', finished_at = ?1, cancellation_requested_at = ?1, updated_at = ?1,
                 heartbeat_at = '', lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
                 record_json = json_set(
                   CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                   '$.status', 'cancelled', '$.finishedAt', ?1, '$.cancellationRequested', 1,
                   '$.cancellationRequestedAt', ?1, '$.errorType', 'agent_cancelled'
                 ),
                 revision = revision + 1
             WHERE job_id IN (
                 SELECT sibling.job_id FROM opencode_pipeline_children AS sibling
                 WHERE sibling.pipeline_id = ?2 AND sibling.job_id <> ?3
               )
               AND status IN ('held', 'pending', 'planned', 'blocked')",
            params![at, pipeline_id.as_str(), child_job_id],
        )?;
        db.execute(
            "UPDATE opencode_jobs
             SET cancellation_requested_at = CASE
                   WHEN cancellation_requested_at IS NULL OR cancellation_requested_at = '' THEN ?1
                   ELSE cancellation_requested_at
                 END,
                 updated_at = ?1,
                 record_json = json_set(
                   CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                   '$.cancellationRequested', 1, '$.cancellationRequestedAt', ?1
                 ),
                 revision = revision + 1
             WHERE job_id IN (
                 SELECT sibling.job_id FROM opencode_pipeline_children AS sibling
                 WHERE sibling.pipeline_id = ?2 AND sibling.job_id <> ?3
               )
               AND status IN ('running', 'validating', 'reviewing', 'testing')",
            params![at, pipeline_id.as_str(), child_job_id],
        )?;
        db.execute(
            "UPDATE opencode_pipelines
             SET status = ?1, updated_at = ?2,
                 record_json = json_set(
                   CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                   '$.status', ?1, '$.finishedAt', ?2
                 ),
                 revision = revision + 1
             WHERE pipeline_id = ?3 AND status IN ('planned', 'running')",
            params![parent_status, at, pipeline_id.as_str()],
        )?;
    }
    Ok(json!({
        "pipelineId": pipeline_id,
        "terminalStatus": terminal_status,
        "parentStatus": parent_status,
        "allChildrenTerminal": active_count == 0,
    }))
}

fn terminal_result<'a>(
    outcome: &'a str,
    branch: &'a str,
    status: &'a str,
    cancellation_won: bool,
    pipeline: Value,
    ownership_lost: bool,
) -> Value {
    json!({
        "ok": true,
        "outcome": outcome,
        "branch": branch,
        "status": status,
        "cancellationWon": cancellation_won,
        "pipelinePropagation": pipeline,
        "ownershipLost": ownership_lost,
    })
}

fn commit_terminal(
    db_path: &str,
    expectation: &TerminalExpectation<'_>,
    pre_exec: &TerminalQueueRecord,
    active: &TerminalQueueRecord,
    cancelled: &TerminalQueueRecord,
    result_encrypted: Option<&str>,
    cancellation_result_encrypted: Option<&str>,
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(mut current) = read_update_row(&tx, expectation.job_id)? else {
        tx.rollback()?;
        return Ok(json!({ "ok": true, "outcome": "lost", "current": Value::Null }));
    };
    if expectation
        .observed_revision
        .is_some_and(|revision| current.revision != revision)
    {
        tx.rollback()?;
        return Ok(json!({ "ok": true, "outcome": "refresh" }));
    }

    let pre_exec_owner = terminal_owner_matches(
        &current,
        expectation.attempted_owner_generation,
        expectation.bridge_instance_id,
    );
    let pre_exec_status = matches!(
        current.status.as_str(),
        "held" | "pending" | "planned" | "blocked"
    );
    let pre_exec_terminal = matches!(pre_exec.status.as_str(), "failed" | "cancelled");
    if pre_exec_owner
        && pre_exec_status
        && pre_exec_terminal
        && current.revision == expectation.attempted_revision
    {
        if pre_exec.status == "cancelled"
            && expectation.defer_cancellation_envelope
            && !expectation.has_cancellation_envelope
        {
            tx.rollback()?;
            return Ok(json!({ "ok": true, "outcome": "needsCancellationEnvelope" }));
        }
        let result = if pre_exec.status == "cancelled" {
            cancellation_result_encrypted
        } else {
            result_encrypted
        };
        let changed = tx.execute(
            "UPDATE opencode_jobs
             SET status = ?, started_at = ?, finished_at = ?, updated_at = ?, heartbeat_at = '',
                 lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
                 record_json = ?, result_encrypted = ?, revision = revision + 1
             WHERE job_id = ? AND status = ? AND revision = ?
               AND owner_instance_id = ? AND owner_generation = ? AND owner_generation <> ''",
            params![
                pre_exec.status.as_str(),
                pre_exec.started_at.as_str(),
                pre_exec.finished_at.as_str(),
                expectation.update_at,
                pre_exec.record_json.as_str(),
                result,
                expectation.job_id,
                current.status.as_str(),
                expectation.attempted_revision,
                expectation.bridge_instance_id,
                expectation.attempted_owner_generation,
            ],
        )?;
        if changed == 1 {
            let pipeline = propagate_pipeline_terminal(
                &tx,
                expectation.job_id,
                pre_exec.status.as_str(),
                if pre_exec.finished_at.is_empty() {
                    expectation.update_at
                } else {
                    pre_exec.finished_at.as_str()
                },
            )?;
            tx.commit()?;
            return Ok(terminal_result(
                "updated",
                "preExec",
                pre_exec.status.as_str(),
                pre_exec.status == "cancelled",
                pipeline,
                false,
            ));
        }
        current = match read_update_row(&tx, expectation.job_id)? {
            Some(current) if current.revision == expectation.attempted_revision => current,
            Some(current) => {
                tx.rollback()?;
                return Ok(json!({ "ok": true, "outcome": "lost", "current": current.to_json() }));
            }
            None => {
                tx.rollback()?;
                return Ok(json!({ "ok": true, "outcome": "lost", "current": Value::Null }));
            }
        };
    }

    let active_changed = tx.execute(
        "UPDATE opencode_jobs
         SET status = ?, started_at = ?, finished_at = ?, updated_at = ?, heartbeat_at = ?, lease_expires_at = ?,
             child_process_id = ?, child_process_started_at = ?, record_json = ?, result_encrypted = ?, revision = revision + 1
         WHERE job_id = ? AND owner_instance_id = ? AND owner_generation = ?
           AND owner_generation <> '' AND revision = ?
           AND status IN ('running', 'validating', 'reviewing', 'testing')
           AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')
           AND EXISTS (
             SELECT 1 FROM bridge_instances
             WHERE instance_id = opencode_jobs.owner_instance_id AND lease_expires_at > ?
           )",
        params![
            active.status.as_str(),
            active.started_at.as_str(),
            active.finished_at.as_str(),
            expectation.update_at,
            active.heartbeat_at.as_str(),
            active.lease_expires_at.as_str(),
            active.child_process_id,
            active.child_process_started_at.as_str(),
            active.record_json.as_str(),
            result_encrypted,
            expectation.job_id,
            expectation.bridge_instance_id,
            expectation.attempted_owner_generation,
            expectation.attempted_revision,
            expectation.update_at,
        ],
    )?;
    if active_changed == 1 {
        let pipeline = propagate_pipeline_terminal(
            &tx,
            expectation.job_id,
            active.status.as_str(),
            if active.finished_at.is_empty() {
                expectation.update_at
            } else {
                active.finished_at.as_str()
            },
        )?;
        tx.commit()?;
        return Ok(terminal_result(
            "updated",
            "active",
            active.status.as_str(),
            false,
            pipeline,
            false,
        ));
    }

    current = read_update_row(&tx, expectation.job_id)?.unwrap_or(current);
    let owns_current = terminal_owner_matches(
        &current,
        expectation.attempted_owner_generation,
        expectation.bridge_instance_id,
    );
    let active_status = matches!(
        current.status.as_str(),
        "running" | "validating" | "reviewing" | "testing"
    );
    if owns_current && active_status && !current.cancellation_requested_at.is_empty() {
        if expectation.defer_cancellation_envelope && !expectation.has_cancellation_envelope {
            tx.rollback()?;
            return Ok(json!({ "ok": true, "outcome": "needsCancellationEnvelope" }));
        }
        let changed = tx.execute(
            "UPDATE opencode_jobs
             SET status = 'cancelled', started_at = ?, finished_at = ?, updated_at = ?, heartbeat_at = '',
                 lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
                 record_json = ?, result_encrypted = ?, revision = revision + 1
             WHERE job_id = ? AND owner_instance_id = ? AND owner_generation = ?
               AND owner_generation <> '' AND revision = ?
               AND status IN ('running', 'validating', 'reviewing', 'testing')
               AND cancellation_requested_at IS NOT NULL AND cancellation_requested_at <> ''",
            params![
                cancelled.started_at.as_str(),
                cancelled.finished_at.as_str(),
                expectation.update_at,
                cancelled.record_json.as_str(),
                cancellation_result_encrypted,
                expectation.job_id,
                expectation.bridge_instance_id,
                expectation.attempted_owner_generation,
                current.revision,
            ],
        )?;
        if changed == 1 {
            let pipeline = propagate_pipeline_terminal(
                &tx,
                expectation.job_id,
                "cancelled",
                if cancelled.finished_at.is_empty() {
                    expectation.update_at
                } else {
                    cancelled.finished_at.as_str()
                },
            )?;
            tx.commit()?;
            return Ok(terminal_result(
                "updated",
                "cancelled",
                "cancelled",
                true,
                pipeline,
                false,
            ));
        }
    }

    let ownership_lost = current.owner_instance_id != expectation.bridge_instance_id
        || current.owner_generation != expectation.attempted_owner_generation
        || current.revision != expectation.attempted_revision;
    current = read_update_row(&tx, expectation.job_id)?.unwrap_or(current);
    let ownership_lost = ownership_lost
        || current.owner_instance_id != expectation.bridge_instance_id
        || current.owner_generation != expectation.attempted_owner_generation
        || current.revision != expectation.attempted_revision;
    tx.rollback()?;
    let mut outcome = terminal_result(
        "lost",
        "",
        current.status.as_str(),
        !current.cancellation_requested_at.is_empty(),
        Value::Null,
        ownership_lost,
    );
    outcome["current"] = current.to_json();
    Ok(outcome)
}

struct PipelineBatchExpectation<'a> {
    bridge_instance_id: &'a str,
    pipeline_id: &'a str,
    expected_revision: i64,
    owner_generation: &'a str,
    max_bytes: i64,
    incoming_bytes: i64,
    commit_at: &'a str,
    commit_lease_expires_at: &'a str,
}

struct PipelineAuthority {
    status: String,
    revision: i64,
    owner_instance_id: String,
    owner_generation: String,
    expected_child_count: i64,
    batch_state: String,
    details_encrypted: Option<String>,
}

fn activate_pipeline_batch(
    db_path: &str,
    expectation: &PipelineBatchExpectation<'_>,
    candidate: &PipelineCandidate,
    children: &[PipelineChild],
) -> Value {
    match activate_pipeline_batch_inner(db_path, expectation, candidate, children) {
        Ok(value) => value,
        Err(error) => {
            let message = error.to_string();
            let error_type = if message.contains("UNIQUE constraint failed") {
                "pipeline_batch_idempotency_conflict"
            } else {
                "pipeline_batch_persistence_failed"
            };
            json!({ "ok": false, "errorType": error_type, "error": message })
        }
    }
}

fn activate_pipeline_batch_inner(
    db_path: &str,
    expectation: &PipelineBatchExpectation<'_>,
    candidate: &PipelineCandidate,
    children: &[PipelineChild],
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let authoritative: Option<PipelineAuthority> = tx
        .query_row(
            "SELECT status, revision, owner_instance_id, owner_generation, expected_child_count, batch_state, details_encrypted
             FROM opencode_pipelines WHERE pipeline_id = ?1",
            [expectation.pipeline_id],
            |row| {
                Ok(PipelineAuthority {
                    status: row.get(0)?,
                    revision: row.get(1)?,
                    owner_instance_id: row.get(2)?,
                    owner_generation: row.get(3)?,
                    expected_child_count: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                    batch_state: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                    details_encrypted: row.get(6)?,
                })
            },
        )
        .optional()?;
    let expected_ids: Vec<&str> = children.iter().map(|child| child.job_id.as_str()).collect();
    if authoritative.as_ref().is_some_and(|authority| {
        authority.status == "running"
            && authority.batch_state == "released"
            && authority.revision == candidate.revision
            && authority.owner_instance_id == expectation.bridge_instance_id
            && authority.owner_generation == expectation.owner_generation
            && authority.expected_child_count == candidate.expected_child_count
            && authority.details_encrypted.as_deref() == Some(candidate.details_encrypted.as_str())
    }) {
        let mut query = tx.prepare(
            "SELECT job_id FROM opencode_pipeline_children WHERE pipeline_id = ?1 ORDER BY ordinal",
        )?;
        let ids = query
            .query_map([expectation.pipeline_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if ids
            .iter()
            .map(String::as_str)
            .eq(expected_ids.iter().copied())
        {
            return Ok(json!({ "ok": true, "queueJobIds": expected_ids }));
        }
    }
    let used_bytes = state_used_bytes(&tx)?;
    let projected_bytes = used_bytes + expectation.incoming_bytes.max(0);
    if projected_bytes >= expectation.max_bytes {
        return Ok(json!({
            "ok": false,
            "errorType": "state_capacity_exceeded",
            "error": format!("Project state database reached its configured soft capacity ({projected_bytes} projected live bytes). Terminal and cancellation updates remain enabled; prune/archive old state before creating new work."),
            "usedBytes": used_bytes,
            "projectedBytes": projected_bytes,
        }));
    }
    let existing_children: i64 = tx.query_row(
        "SELECT COUNT(*) FROM opencode_pipeline_children WHERE pipeline_id = ?1",
        [expectation.pipeline_id],
        |row| row.get(0),
    )?;
    let claim_matches = match &authoritative {
        Some(authority) => {
            authority.status == "planned"
                && authority.revision == expectation.expected_revision
                && authority.owner_instance_id == expectation.bridge_instance_id
                && authority.owner_generation == expectation.owner_generation
                && existing_children == 0
                && authority.expected_child_count == 0
                && matches!(
                    if authority.batch_state.is_empty() {
                        "unstarted"
                    } else {
                        authority.batch_state.as_str()
                    },
                    "unstarted" | "legacy"
                )
        }
        None => false,
    };
    if !claim_matches {
        return Ok(json!({
            "ok": false,
            "errorType": "pipeline_concurrent_update",
            "error": "Pipeline activation ownership or revision changed before the atomic batch transaction.",
        }));
    }
    for (ordinal, child) in children.iter().enumerate() {
        let held_status = "held";
        tx.execute(
            "INSERT INTO opencode_jobs
             (job_id, cwd, status, agent, mode, created_at, started_at, finished_at, record_json,
              owner_instance_id, owner_process_id, owner_generation, updated_at, heartbeat_at, lease_expires_at,
              cancellation_requested_at, child_process_id, child_process_started_at, revision,
              idempotency_key, request_encrypted, result_encrypted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', '', ?7, ?8, ?9, ?10, ?11, ?11, ?12, '', 0, '', 0, ?13, ?14, ?15)",
            params![
                child.job_id.as_str(),
                child.cwd.as_str(),
                held_status,
                child.agent.as_str(),
                child.mode.as_str(),
                child.created_at.as_str(),
                child.held_record_json.as_str(),
                child.owner_instance_id.as_str(),
                child.owner_process_id,
                child.owner_generation.as_str(),
                expectation.commit_at,
                expectation.commit_lease_expires_at,
                child.idempotency_key.as_deref().filter(|value| !value.is_empty()),
                child.request_encrypted.as_str(),
                child.result_encrypted.as_str(),
            ],
        )?;
        tx.execute(
            "INSERT INTO opencode_pipeline_children (pipeline_id, ordinal, job_id, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                expectation.pipeline_id,
                i64::try_from(ordinal).unwrap_or(i64::MAX),
                child.job_id.as_str(),
                expectation.commit_at,
            ],
        )?;
        let released = tx.execute(
            "UPDATE opencode_jobs
             SET status = 'pending', updated_at = ?1, record_json = ?2, revision = revision + 1
             WHERE job_id = ?3 AND status = 'held' AND revision = 0
               AND owner_instance_id = ?4 AND owner_generation = ?5",
            params![
                expectation.commit_at,
                child.pending_record_json.as_str(),
                child.job_id.as_str(),
                expectation.bridge_instance_id,
                child.owner_generation.as_str(),
            ],
        )?;
        if released != 1 {
            return Ok(json!({
                "ok": false,
                "errorType": "pipeline_batch_persistence_failed",
                "error": "Pipeline child release CAS failed.",
            }));
        }
    }
    let cleanup_state = if candidate.cleanup_state.is_empty() {
        "none"
    } else {
        candidate.cleanup_state.as_str()
    };
    let activated = tx.execute(
        "UPDATE opencode_pipelines
         SET status = 'running', updated_at = ?1, record_json = ?2, details_encrypted = ?3, revision = ?4,
             owner_heartbeat_at = ?1, owner_lease_expires_at = ?5, expected_child_count = ?6,
             batch_state = 'released', cleanup_state = ?7, queue_mode = 'sqlite'
         WHERE pipeline_id = ?8 AND revision = ?9 AND status = 'planned'
           AND owner_instance_id = ?10 AND owner_generation = ?11
           AND owner_lease_expires_at > ?1
           AND EXISTS (
             SELECT 1 FROM bridge_instances
             WHERE instance_id = opencode_pipelines.owner_instance_id AND lease_expires_at > ?1
           )",
        params![
            expectation.commit_at,
            candidate.record_json.as_str(),
            candidate.details_encrypted.as_str(),
            candidate.revision,
            expectation.commit_lease_expires_at,
            candidate.expected_child_count,
            cleanup_state,
            expectation.pipeline_id,
            expectation.expected_revision,
            expectation.bridge_instance_id,
            expectation.owner_generation,
        ],
    )?;
    if activated != 1 {
        return Ok(json!({
            "ok": false,
            "errorType": "pipeline_batch_persistence_failed",
            "error": "Pipeline activation CAS failed.",
        }));
    }
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "queueJobIds": expected_ids,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn fixture() -> (String, Connection) {
        let path = crate::test_paths::unique_temp_path("bridge-requeue", ".sqlite");
        let path_string = path.to_string_lossy().into_owned();
        let db = Connection::open(&path_string).unwrap();
        db.execute_batch(
            "CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, status TEXT, revision INTEGER,
             record_json TEXT, updated_at TEXT, cancellation_requested_at TEXT);
             INSERT INTO opencode_jobs VALUES ('job', 'failed', 2, '{\"requeuedAs\":\"\",\"retryDecisionOutcome\":\"\"}', '', '');",
        )
        .unwrap();
        (path_string, db)
    }

    fn admission_fixture() -> (String, Connection) {
        let path = crate::test_paths::unique_temp_path("bridge-admission", ".sqlite");
        let path_string = path.to_string_lossy().into_owned();
        let db = Connection::open(&path_string).unwrap();
        db.execute_batch(
            "CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
             mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
             owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
             heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
             child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
             idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);",
        )
        .unwrap();
        (path_string, db)
    }

    fn update_fixture() -> (String, Connection) {
        let (path, db) = admission_fixture();
        db.execute_batch(
            "CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
             CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT, created_at TEXT);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
               created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER,
               request_encrypted TEXT, details_encrypted TEXT, owner_instance_id TEXT,
               owner_generation TEXT, owner_heartbeat_at TEXT, owner_lease_expires_at TEXT,
               expected_child_count INTEGER, batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
             INSERT INTO bridge_instances VALUES ('bridge', '2999-01-01T00:00:00.000Z');
             INSERT INTO opencode_jobs VALUES ('job', 'root', 'running', 'builder', 'write',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '',
               '{\"revision\":2,\"status\":\"running\"}', 'bridge', 7, 'gen',
               '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z',
               '2999-01-01T00:00:00.000Z', '', 0, '', 2, 'key', 'cipher', NULL);",
        )
        .unwrap();
        (path, db)
    }

    fn update_record(revision: i64) -> UpdateQueueRecord {
        UpdateQueueRecord {
            cwd: "root".into(),
            status: "running".into(),
            agent: "builder".into(),
            mode: "write".into(),
            started_at: "2026-01-01T00:00:01.000Z".into(),
            finished_at: String::new(),
            record_json: format!(r#"{{"revision":{revision},"status":"running"}}"#),
            owner_instance_id: "bridge".into(),
            owner_process_id: 7,
            owner_generation: "gen".into(),
            heartbeat_at: "2026-01-01T00:00:03.000Z".into(),
            lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
            cancellation_requested_at: String::new(),
            child_process_id: 0,
            child_process_started_at: String::new(),
            result_encrypted: Some("result-cipher".into()),
        }
    }

    fn update_expectation() -> UpdateExpectation<'static> {
        UpdateExpectation {
            job_id: "job",
            expected_status: "running",
            expected_revision: 2,
            owner_generation: "gen",
            bridge_instance_id: "bridge",
            update_at: "2026-01-01T00:00:04.000Z",
        }
    }

    fn terminal_record(status: &str, revision: i64) -> TerminalQueueRecord {
        TerminalQueueRecord {
            status: status.into(),
            started_at: "2026-01-01T00:00:01.000Z".into(),
            finished_at: "2026-01-01T00:00:05.000Z".into(),
            record_json: format!(r#"{{"revision":{revision},"status":"{status}"}}"#),
            heartbeat_at: "2026-01-01T00:00:02.000Z".into(),
            lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
            child_process_id: 0,
            child_process_started_at: String::new(),
        }
    }

    fn terminal_expectation(
        attempted_revision: i64,
        defer: bool,
        has_envelope: bool,
    ) -> TerminalExpectation<'static> {
        TerminalExpectation {
            job_id: "job",
            attempted_revision,
            observed_revision: None,
            attempted_owner_generation: "gen",
            bridge_instance_id: "bridge",
            defer_cancellation_envelope: defer,
            has_cancellation_envelope: has_envelope,
            update_at: "2026-01-01T00:00:04.000Z",
        }
    }

    #[test]
    fn mark_requeued_is_cas_guarded_and_idempotent() {
        let (path, db) = fixture();
        let first = mark_requeued(&path, "job", "next", "2026-01-01T00:00:00.000Z", &[]).unwrap();
        assert_eq!(first["marked"], true);
        let row = db
            .query_row(
                "SELECT revision, record_json FROM opencode_jobs WHERE job_id = 'job'",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(row.0, 3);
        assert!(row.1.contains("\"requeuedAs\":\"next\""));
        assert_eq!(
            mark_requeued(&path, "job", "other", "2026-01-01T00:00:00.000Z", &[]).unwrap()["marked"],
            false
        );
        assert_eq!(
            mark_requeued(&path, "job", "next", "2026-01-01T00:00:00.000Z", &[]).unwrap()["marked"],
            true
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn terminal_predicates_patch_or_read_without_writing() {
        let (path, db) = fixture();
        let patched = patch_terminal(
            &path,
            "job",
            &json!({ "retryDecisionOutcome": "gave_up", "attemptHistory": ["a"] }),
            "retrySettle",
            "2026-01-01T00:00:00.000Z",
            &[],
        )
        .unwrap();
        assert_eq!(patched["patched"], true);
        let read = read_terminal(&path, "job", &[]).unwrap();
        assert_eq!(read["summary"]["retryDecisionOutcome"], "gave_up");
        let refused = patch_terminal(
            &path,
            "job",
            &json!({ "x": 1 }),
            "retrySettle",
            "2026-01-01T00:00:00.000Z",
            &[],
        )
        .unwrap();
        assert_eq!(refused["patched"], false);
        let never = patch_terminal(&path, "job", &json!({ "x": 1 }), "never", "now", &[]).unwrap();
        assert_eq!(never["reason"], "condition");
        let _ = std::fs::remove_file(path);
        drop(db);
    }

    #[test]
    fn missing_nonterminal_and_custom_terminal_rows_fail_closed() {
        let (path, db) = fixture();
        db.execute(
            "UPDATE opencode_jobs SET status = 'running' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(read_terminal(&path, "job", &[]).unwrap()["found"], false);
        assert_eq!(
            mark_requeued(&path, "job", "next", "now", &[]).unwrap()["marked"],
            false
        );
        assert_eq!(
            patch_terminal(&path, "job", &json!({"x":1}), "notRequeued", "now", &[]).unwrap()["patched"],
            false
        );
        assert_eq!(
            read_terminal(&path, "missing", &[]).unwrap()["found"],
            false
        );
        db.execute(
            "UPDATE opencode_jobs SET status = 'failed' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            mark_requeued(&path, "job", "next", "now", &["failed".into()]).unwrap()["marked"],
            true
        );
        assert_eq!(
            patch_terminal(&path, "job", &json!({"x":1}), "unknown", "now", &[]).unwrap()["reason"],
            "condition"
        );
        assert_eq!(
            patch_terminal(&path, "job", &json!({"x":1}), "notRequeued", "now", &[]).unwrap()["patched"],
            false
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn connection_pragmas_match_the_node_writer() {
        let (path, db) = fixture();
        drop(db);
        let native = open_db(&path).unwrap();
        let synchronous: i64 = native
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        let secure_delete: i64 = native
            .query_row("PRAGMA secure_delete", [], |row| row.get(0))
            .unwrap();
        let foreign_keys: i64 = native
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        let busy_timeout: i64 = native
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        let journal_mode: String = native
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(synchronous, 2);
        assert_eq!(secure_delete, 1);
        assert_eq!(foreign_keys, 1);
        assert_eq!(busy_timeout, 5000);
        assert_eq!(journal_mode.to_lowercase(), "wal");
        drop(native);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn admission_inserts_deduplicates_and_refuses_conflicts() {
        let (path, db) = admission_fixture();
        let admitted = |job_id: &str, key: Option<&str>| AdmittedQueueRecord {
            job_id: job_id.into(),
            cwd: "root".into(),
            status: "pending".into(),
            agent: "builder".into(),
            mode: "write".into(),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            started_at: String::new(),
            finished_at: String::new(),
            record_json: format!(r#"{{"jobId":"{job_id}","requestFingerprint":"fp-1"}}"#),
            owner_instance_id: "bridge".into(),
            owner_process_id: 7,
            owner_generation: "gen".into(),
            heartbeat_at: "2026-01-01T00:00:00.000Z".into(),
            lease_expires_at: "2026-01-01T00:01:00.000Z".into(),
            cancellation_requested_at: String::new(),
            child_process_id: 0,
            child_process_started_at: String::new(),
            revision: 0,
            idempotency_key: key.map(str::to_owned),
            request_encrypted: Some("request-cipher".into()),
            result_encrypted: None,
        };
        let inserted = admit_record(
            &path,
            &admitted("job-1", Some("key-1")),
            "fp-1",
            "2026-01-01T00:00:00.000Z",
            i64::MAX,
        )
        .unwrap();
        assert_eq!(inserted["outcome"], "inserted");
        assert_eq!(inserted["status"], "pending");
        let row = db
            .query_row(
                "SELECT status, request_encrypted, owner_process_id FROM opencode_jobs WHERE job_id = 'job-1'",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("pending".into(), "request-cipher".into(), 7));
        let deduplicated = admit_record(
            &path,
            &admitted("job-2", Some("key-1")),
            "fp-1",
            "2026-01-01T00:00:00.000Z",
            i64::MAX,
        )
        .unwrap();
        assert_eq!(deduplicated["outcome"], "deduplicated");
        assert_eq!(deduplicated["jobId"], "job-1");
        let conflict = admit_record(
            &path,
            &admitted("job-3", Some("key-1")),
            "fp-2",
            "2026-01-01T00:00:00.000Z",
            i64::MAX,
        )
        .unwrap();
        assert_eq!(conflict["outcome"], "idempotencyConflict");
        assert_eq!(conflict["jobId"], "job-1");
        let existing = admit_record(
            &path,
            &admitted("job-1", Some("key-2")),
            "fp-2",
            "2026-01-01T00:00:00.000Z",
            i64::MAX,
        )
        .unwrap();
        assert_eq!(existing["outcome"], "existing");
        assert_eq!(
            admit_record(
                &path,
                &admitted("job-4", None),
                "",
                "2026-01-01T00:00:00.000Z",
                i64::MAX,
            )
            .unwrap()["outcome"],
            "inserted"
        );
        assert_eq!(
            admit_record(
                &path,
                &admitted("job-5", None),
                "",
                "2026-01-01T00:00:00.000Z",
                i64::MAX,
            )
            .unwrap()["outcome"],
            "inserted"
        );
        let capacity = admit_record(
            &path,
            &admitted("job-6", None),
            "",
            "2026-01-01T00:00:00.000Z",
            1,
        )
        .unwrap();
        assert_eq!(capacity["outcome"], "capacity");
        assert_eq!(capacity["errorType"], "state_capacity_exceeded");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM opencode_jobs", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn update_prepare_and_commit_enforce_owner_revision_and_lease() {
        let (path, db) = update_fixture();
        let prepared = prepare_update(&path, "job", 2, "gen", "bridge").unwrap();
        assert_eq!(prepared["outcome"], "ready");
        assert_eq!(prepared["heartbeatOnly"], false);
        assert_eq!(prepared["current"]["revision"], 2);
        let committed = commit_update(&path, &update_expectation(), &update_record(3)).unwrap();
        assert_eq!(committed["outcome"], "updated");
        let row = db
            .query_row(
                "SELECT revision, record_json, result_encrypted FROM opencode_jobs WHERE job_id = 'job'",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
            )
            .unwrap();
        assert_eq!(row.0, 3);
        assert!(row.1.contains("\"revision\":3"));
        assert_eq!(row.2, "result-cipher");

        let stale = commit_update(&path, &update_expectation(), &update_record(3)).unwrap();
        assert_eq!(stale["outcome"], "lost");
        assert_eq!(stale["current"]["revision"], 3);

        db.execute(
            "UPDATE opencode_jobs SET revision = 4, record_json = '{\"revision\":3,\"status\":\"running\"}' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        let heartbeat = prepare_update(&path, "job", 3, "gen", "bridge").unwrap();
        assert_eq!(heartbeat["outcome"], "ready");
        assert_eq!(heartbeat["heartbeatOnly"], true);
        assert_eq!(heartbeat["current"]["revision"], 4);

        db.execute(
            "UPDATE opencode_jobs SET owner_generation = 'foreign' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            prepare_update(&path, "job", 4, "gen", "bridge").unwrap()["outcome"],
            "notPersisted"
        );
        db.execute(
            "UPDATE opencode_jobs SET owner_generation = 'gen', status = 'completed' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            prepare_update(&path, "job", 4, "gen", "bridge").unwrap()["outcome"],
            "notPersisted"
        );
        assert_eq!(
            prepare_update(&path, "missing", 1, "gen", "bridge").unwrap()["outcome"],
            "missing"
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn update_commit_refuses_cancellation_and_expired_bridge_lease() {
        let (path, db) = update_fixture();
        db.execute(
            "UPDATE opencode_jobs SET cancellation_requested_at = '2026-01-01T00:00:03.000Z' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            commit_update(&path, &update_expectation(), &update_record(3)).unwrap()["outcome"],
            "lost"
        );
        db.execute(
            "UPDATE opencode_jobs SET cancellation_requested_at = '' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        db.execute(
            "UPDATE bridge_instances SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE instance_id = 'bridge'",
            [],
        )
        .unwrap();
        assert_eq!(
            commit_update(&path, &update_expectation(), &update_record(3)).unwrap()["outcome"],
            "lost"
        );
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn terminal_commit_branches_and_cancellation_envelope() {
        let (path, db) = update_fixture();
        let prepared = prepare_terminal(&path, "job", 2, "gen", "bridge").unwrap();
        assert_eq!(prepared["outcome"], "ready");
        assert_eq!(prepared["attemptedRevision"], 2);
        let active = terminal_record("failed", 3);
        let pre_exec = terminal_record("failed", 3);
        let cancelled = terminal_record("cancelled", 3);
        let committed = commit_terminal(
            &path,
            &terminal_expectation(2, true, false),
            &pre_exec,
            &active,
            &cancelled,
            Some("result"),
            None,
        )
        .unwrap();
        assert_eq!(committed["outcome"], "updated");
        assert_eq!(committed["branch"], "active");
        assert_eq!(committed["status"], "failed");
        assert_eq!(committed["cancellationWon"], false);

        db.execute(
            "UPDATE opencode_jobs SET status = 'running', revision = 3, cancellation_requested_at = '2026-01-01T00:00:03.000Z' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        let active = terminal_record("completed", 4);
        let cancelled = terminal_record("cancelled", 4);
        let needs = commit_terminal(
            &path,
            &terminal_expectation(3, true, false),
            &terminal_record("failed", 4),
            &active,
            &cancelled,
            Some("result"),
            Some("envelope"),
        )
        .unwrap();
        assert_eq!(needs["outcome"], "needsCancellationEnvelope");
        let cancelled_commit = commit_terminal(
            &path,
            &terminal_expectation(3, true, true),
            &terminal_record("failed", 4),
            &active,
            &cancelled,
            Some("result"),
            Some("envelope"),
        )
        .unwrap();
        assert_eq!(cancelled_commit["outcome"], "updated");
        assert_eq!(cancelled_commit["branch"], "cancelled");
        assert_eq!(cancelled_commit["cancellationWon"], true);

        db.execute(
            "UPDATE opencode_jobs SET status = 'pending', revision = 4, cancellation_requested_at = '' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        let pre = terminal_record("cancelled", 5);
        let needs = commit_terminal(
            &path,
            &terminal_expectation(4, true, false),
            &pre,
            &terminal_record("failed", 5),
            &terminal_record("cancelled", 5),
            Some("result"),
            Some("envelope"),
        )
        .unwrap();
        assert_eq!(needs["outcome"], "needsCancellationEnvelope");
        let pre_commit = commit_terminal(
            &path,
            &terminal_expectation(4, true, true),
            &pre,
            &terminal_record("failed", 5),
            &terminal_record("cancelled", 5),
            Some("result"),
            Some("envelope"),
        )
        .unwrap();
        assert_eq!(pre_commit["outcome"], "updated");
        assert_eq!(pre_commit["branch"], "preExec");
        assert_eq!(pre_commit["cancellationWon"], true);
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn terminal_commit_propagates_a_pipeline_and_reports_lost_ownership() {
        let (path, db) = update_fixture();
        db.execute_batch(
            "INSERT INTO opencode_pipelines (pipeline_id, status, record_json, revision) VALUES ('pipe', 'planned', '{\"status\":\"planned\"}', 1);
             INSERT INTO opencode_pipeline_children VALUES ('pipe', 0, 'job', '2026-01-01T00:00:00.000Z');
             INSERT INTO opencode_pipeline_children VALUES ('pipe', 1, 'sibling', '2026-01-01T00:00:00.000Z');
             INSERT INTO opencode_jobs VALUES ('sibling', 'root', 'pending', 'builder', 'read',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '',
               '{\"revision\":2,\"status\":\"pending\"}', 'bridge', 7, 'gen',
               '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z',
               '2999-01-01T00:00:00.000Z', '', 0, '', 2, 'key-2', 'cipher', NULL);",
        )
        .unwrap();
        let committed = commit_terminal(
            &path,
            &terminal_expectation(2, false, false),
            &terminal_record("failed", 3),
            &terminal_record("failed", 3),
            &terminal_record("cancelled", 3),
            Some("result"),
            None,
        )
        .unwrap();
        assert_eq!(committed["outcome"], "updated");
        assert_eq!(committed["pipelinePropagation"]["pipelineId"], "pipe");
        assert_eq!(committed["pipelinePropagation"]["parentStatus"], "failed");
        let sibling: String = db
            .query_row(
                "SELECT status FROM opencode_jobs WHERE job_id = 'sibling'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(sibling, "cancelled");
        let pipeline: String = db
            .query_row(
                "SELECT status FROM opencode_pipelines WHERE pipeline_id = 'pipe'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pipeline, "failed");

        let lost = commit_terminal(
            &path,
            &terminal_expectation(1, false, false),
            &terminal_record("failed", 2),
            &terminal_record("failed", 2),
            &terminal_record("cancelled", 2),
            Some("result"),
            None,
        )
        .unwrap();
        assert_eq!(lost["outcome"], "lost");
        assert_eq!(lost["ownershipLost"], true);
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn pipeline_activation_inserts_children_releases_them_and_fences_replay() {
        let (path, db) = update_fixture();
        db.execute_batch(
            "INSERT INTO opencode_pipelines VALUES ('pipe', 'root', 'planned',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
               '{\"status\":\"planned\",\"revision\":3}', 3, 'request', NULL,
               'bridge', 'gen', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
               0, 'unstarted', 'none', 'sqlite');",
        )
        .unwrap();
        let candidate = PipelineCandidate {
            record_json: r#"{"status":"running","revision":4}"#.into(),
            details_encrypted: "details".into(),
            revision: 4,
            expected_child_count: 2,
            cleanup_state: "none".into(),
        };
        let child = |index: i64| PipelineChild {
            job_id: format!("child-{index}"),
            cwd: "root".into(),
            agent: "builder".into(),
            mode: "write".into(),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            owner_instance_id: "bridge".into(),
            owner_process_id: 7,
            owner_generation: "gen".into(),
            idempotency_key: Some(format!("key-{index}")),
            request_encrypted: "cipher".into(),
            result_encrypted: "result".into(),
            held_record_json: format!(
                r#"{{"jobId":"child-{index}","status":"held","revision":0}}"#
            ),
            pending_record_json: format!(
                r#"{{"jobId":"child-{index}","status":"pending","revision":1}}"#
            ),
        };
        let expectation = PipelineBatchExpectation {
            bridge_instance_id: "bridge",
            pipeline_id: "pipe",
            expected_revision: 3,
            owner_generation: "gen",
            max_bytes: i64::MAX,
            incoming_bytes: 100,
            commit_at: "2026-01-01T00:00:05.000Z",
            commit_lease_expires_at: "2999-01-01T00:00:00.000Z",
        };
        let activated =
            activate_pipeline_batch(&path, &expectation, &candidate, &[child(1), child(2)]);
        assert_eq!(activated["ok"], true);
        assert_eq!(activated["queueJobIds"][1], "child-2");
        let jobs: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM opencode_jobs WHERE job_id LIKE 'child-%' AND status='pending' AND revision=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(jobs, 2);
        let children: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM opencode_pipeline_children WHERE pipeline_id='pipe'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(children, 2);
        let pipeline: (String, i64, i64) = db
            .query_row(
                "SELECT status, revision, expected_child_count FROM opencode_pipelines WHERE pipeline_id='pipe'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(pipeline, ("running".into(), 4, 2));
        let replay =
            activate_pipeline_batch(&path, &expectation, &candidate, &[child(1), child(2)]);
        assert_eq!(replay, activated);
        let capacity = activate_pipeline_batch(
            &path,
            &PipelineBatchExpectation {
                max_bytes: 1,
                ..expectation
            },
            &candidate,
            &[child(1)],
        );
        assert_eq!(capacity["errorType"], "state_capacity_exceeded");
        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn request_dispatch_reports_unavailable_storage() {
        let outcome = handle(QueueRequeueRequest::ReadTerminal {
            db_path: "Z:\\missing\\bridge-state.sqlite".into(),
            job_id: "a".into(),
            terminal_statuses: vec![],
        });
        assert_eq!(outcome["ok"], false);
        let outcome = handle(QueueRequeueRequest::MarkRequeued {
            db_path: "Z:\\missing\\bridge-state.sqlite".into(),
            job_id: "a".into(),
            new_job_id: "b".into(),
            now: "now".into(),
            terminal_statuses: vec![],
        });
        assert_eq!(outcome["ok"], false);
        let outcome = handle(QueueRequeueRequest::PatchTerminal {
            db_path: "Z:\\missing\\bridge-state.sqlite".into(),
            job_id: "a".into(),
            fields: json!({}),
            predicate: "never".into(),
            now: "now".into(),
            terminal_statuses: vec![],
        });
        assert_eq!(outcome["ok"], false);
    }

    #[test]
    fn dispatch_and_predicate_edges_cover_valid_rows() {
        let (path, db) = fixture();
        assert_eq!(
            handle(QueueRequeueRequest::ReadTerminal {
                db_path: path.clone(),
                job_id: "job".into(),
                terminal_statuses: vec![]
            })["summary"]["requeuedAs"],
            ""
        );
        assert_eq!(
            handle(QueueRequeueRequest::PatchTerminal {
                db_path: path.clone(),
                job_id: "job".into(),
                fields: json!({"retryDecisionOutcome":"none"}),
                predicate: "retrySettle".into(),
                now: "now".into(),
                terminal_statuses: vec![]
            })["patched"],
            true
        );
        db.execute(
            "UPDATE opencode_jobs SET record_json = NULL WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            read_terminal(&path, "job", &[]).unwrap()["summary"],
            json!({})
        );
        db.execute(
            "UPDATE opencode_jobs SET record_json = '{\"requeuedAs\":\"other\"}' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            mark_requeued(&path, "job", "next", "now", &[]).unwrap()["marked"],
            false
        );
        db.execute(
            "UPDATE opencode_jobs SET record_json = '{\"requeuedAs\":\"next\",\"retryDecisionOutcome\":\"requeued\"}' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            mark_requeued(&path, "job", "next", "now", &[]).unwrap()["marked"],
            true
        );
        for summary in [
            "{\"parentJobId\":\"p\"}",
            "{\"cancellationRequested\":true}",
            "{\"completionOutcome\":\"gave_up\"}",
            "{\"retryDecisionOutcome\":\"gave_up\"}",
        ] {
            db.execute(
                "UPDATE opencode_jobs SET record_json = ? WHERE job_id = 'job'",
                [summary],
            )
            .unwrap();
            assert_eq!(
                patch_terminal(&path, "job", &json!({"x":1}), "retrySettle", "now", &[]).unwrap()["patched"],
                false
            );
        }
        db.execute(
            "UPDATE opencode_jobs SET record_json = '{}' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            patch_terminal(&path, "job", &json!({"x":1}), "notRequeued", "now", &[]).unwrap()["patched"],
            true
        );
        assert!(parse_summary("{bad").is_none());
        db.execute(
            "UPDATE opencode_jobs SET record_json = '{bad' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            mark_requeued(&path, "job", "next", "now", &[]).unwrap()["reason"],
            "the original record is unreadable"
        );
        assert_eq!(
            patch_terminal(&path, "job", &json!({"x":1}), "notRequeued", "now", &[]).unwrap()["reason"],
            "the record is unreadable"
        );
        db.execute(
            "UPDATE opencode_jobs SET record_json = '{}' WHERE job_id = 'job'",
            [],
        )
        .unwrap();
        assert_eq!(
            handle(QueueRequeueRequest::MarkRequeued {
                db_path: path.clone(),
                job_id: "job".into(),
                new_job_id: "next".into(),
                now: "now".into(),
                terminal_statuses: vec![]
            })["marked"],
            true
        );
        let _ = std::fs::remove_file(path);
    }
}
