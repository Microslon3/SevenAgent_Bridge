//! Direct-run audit SQLite transactions.
//!
//! Process liveness, result sealing/opening, redaction and identifier policy
//! stay in Node. This module owns the start/finish/prune row transactions.

use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DirectRunAuditRequest {
    Start {
        db_path: String,
        record: DirectRunStart,
        max_rows: i64,
        retention_cutoff_iso: String,
        now: String,
        #[serde(default)]
        orphan_run_ids: Vec<String>,
    },
    Finish {
        db_path: String,
        record: DirectRunFinish,
    },
    Prune {
        db_path: String,
        max_rows: i64,
        retention_cutoff_iso: String,
        now: String,
        #[serde(default)]
        orphan_run_ids: Vec<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectRunStart {
    pub run_id: String,
    pub project_key: String,
    pub kind: String,
    #[serde(default)]
    pub job_id: String,
    pub started_at: String,
    pub agent: String,
    #[serde(default)]
    pub runner_profile: String,
    #[serde(default)]
    pub codex_profile: String,
    #[serde(default)]
    pub owner_instance_id: String,
    #[serde(default)]
    pub owner_process_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectRunFinish {
    pub run_id: String,
    pub status: String,
    #[serde(default)]
    pub error_type: String,
    pub finished_at: String,
    pub duration_ms: i64,
    #[serde(default)]
    pub configured_model: String,
    #[serde(default)]
    pub model_evidence_present: bool,
    #[serde(default)]
    pub metrics: DirectRunMetrics,
    #[serde(default)]
    pub result_sealed: Option<String>,
    #[serde(default)]
    pub result_chars: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectRunMetrics {
    pub agent_run_ms: Option<i64>,
    pub startup_ms: Option<i64>,
    pub provider_wait_ms: Option<i64>,
    pub usage_steps: Option<i64>,
    pub input_count: Option<i64>,
    pub output_count: Option<i64>,
    pub reasoning_count: Option<i64>,
    pub cache_read_count: Option<i64>,
    pub cache_write_count: Option<i64>,
    pub cost: Option<f64>,
    pub provider_retry_warnings: Option<i64>,
}

pub fn handle(request: DirectRunAuditRequest) -> Value {
    match request {
        DirectRunAuditRequest::Start {
            db_path,
            record,
            max_rows,
            retention_cutoff_iso,
            now,
            orphan_run_ids,
        } => match start(
            &db_path,
            &record,
            max_rows,
            &retention_cutoff_iso,
            &now,
            &orphan_run_ids,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        DirectRunAuditRequest::Finish { db_path, record } => match finish(&db_path, &record) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
        DirectRunAuditRequest::Prune {
            db_path,
            max_rows,
            retention_cutoff_iso,
            now,
            orphan_run_ids,
        } => match prune(
            &db_path,
            max_rows,
            &retention_cutoff_iso,
            &now,
            &orphan_run_ids,
        ) {
            Ok(value) => value,
            Err(error) => unavailable(error),
        },
    }
}

fn unavailable(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "direct_run_audit_unavailable", "error": error.to_string() })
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

fn prune_rows(
    db: &Connection,
    max_rows: i64,
    retention_cutoff_iso: &str,
    now: &str,
    orphan_run_ids: &[String],
) -> rusqlite::Result<(usize, usize, usize)> {
    let mut abandoned = 0;
    for run_id in orphan_run_ids {
        abandoned += db.execute(
            "UPDATE opencode_direct_runs SET status = 'abandoned', error_type = 'direct_run_owner_gone',
             finished_at = ?1 WHERE run_id = ?2 AND status = 'started'",
            params![now, run_id],
        )?;
    }
    let expired = db.execute(
        "DELETE FROM opencode_direct_runs WHERE finished_at IS NOT NULL AND finished_at < ?1",
        [retention_cutoff_iso],
    )?;
    let count: i64 = db.query_row("SELECT COUNT(*) FROM opencode_direct_runs", [], |row| {
        row.get(0)
    })?;
    let excess = count - max_rows;
    let capped = if excess > 0 {
        db.execute(
            "DELETE FROM opencode_direct_runs WHERE run_id IN (
               SELECT run_id FROM opencode_direct_runs WHERE finished_at IS NOT NULL
               ORDER BY finished_at, run_id LIMIT ?1
             )",
            [excess],
        )?
    } else {
        0
    };
    Ok((abandoned, expired, capped))
}

fn start(
    db_path: &str,
    record: &DirectRunStart,
    max_rows: i64,
    retention_cutoff_iso: &str,
    now: &str,
    orphan_run_ids: &[String],
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (abandoned, expired, capped) =
        prune_rows(&tx, max_rows - 1, retention_cutoff_iso, now, orphan_run_ids)?;
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM opencode_direct_runs", [], |row| {
        row.get(0)
    })?;
    if count >= max_rows {
        tx.rollback()?;
        return Ok(json!({
            "ok": false,
            "errorType": "direct_run_audit_full",
            "error": "Direct run audit is full of unfinished records.",
        }));
    }
    tx.execute(
        "INSERT INTO opencode_direct_runs
         (run_id, project_key, kind, job_id, status, started_at, agent, runner_profile, codex_profile,
          owner_instance_id, owner_process_id)
         VALUES (?1, ?2, ?3, ?4, 'started', ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            record.run_id,
            record.project_key,
            record.kind,
            record.job_id,
            record.started_at,
            record.agent,
            record.runner_profile,
            record.codex_profile,
            record.owner_instance_id,
            record.owner_process_id,
        ],
    )?;
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "abandoned": abandoned,
        "expired": expired,
        "capped": capped,
    }))
}

fn finish(db_path: &str, record: &DirectRunFinish) -> rusqlite::Result<Value> {
    let db = open_db(db_path)?;
    let metrics = &record.metrics;
    let changed = db.execute(
        "UPDATE opencode_direct_runs SET status = ?1, error_type = ?2, finished_at = ?3,
         duration_ms = ?4, configured_model = ?5, model_evidence_present = ?6, agent_run_ms = ?7,
         startup_ms = ?8, provider_wait_ms = ?9, usage_steps = ?10, tokens_input = ?11,
         tokens_output = ?12, tokens_reasoning = ?13, tokens_cache_read = ?14,
         tokens_cache_write = ?15, cost = ?16, provider_retry_warnings = ?17,
         result_sealed = ?18, result_chars = ?19 WHERE run_id = ?20",
        params![
            record.status,
            record.error_type,
            record.finished_at,
            record.duration_ms,
            record.configured_model,
            if record.model_evidence_present { 1 } else { 0 },
            metrics.agent_run_ms,
            metrics.startup_ms,
            metrics.provider_wait_ms,
            metrics.usage_steps,
            metrics.input_count,
            metrics.output_count,
            metrics.reasoning_count,
            metrics.cache_read_count,
            metrics.cache_write_count,
            metrics.cost,
            metrics.provider_retry_warnings,
            record.result_sealed,
            record.result_chars,
            record.run_id,
        ],
    )?;
    if changed == 1 {
        return Ok(json!({ "ok": true }));
    }
    Ok(json!({
        "ok": false,
        "errorType": "direct_run_audit_missing",
        "error": "Direct run audit record is missing.",
    }))
}

fn prune(
    db_path: &str,
    max_rows: i64,
    retention_cutoff_iso: &str,
    now: &str,
    orphan_run_ids: &[String],
) -> rusqlite::Result<Value> {
    let mut db = open_db(db_path)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (abandoned, expired, capped) =
        prune_rows(&tx, max_rows, retention_cutoff_iso, now, orphan_run_ids)?;
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "abandoned": abandoned,
        "expired": expired,
        "capped": capped,
    }))
}

#[cfg(test)]
mod tests;
