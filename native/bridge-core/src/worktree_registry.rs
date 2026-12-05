//! Worktree artifact registry transactions.
//!
//! The operation dispatch stays here; the SQLite transactions live in
//! `ops.rs`. Filesystem discovery and measurement stay in Node.

use serde::Deserialize;
use serde_json::Value;

mod ops;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorktreeRegistryRequest {
    Status {
        db_path: String,
        worktree_path: String,
        cwd: String,
    },
    Reconcile {
        db_path: String,
        cwd: String,
        now: String,
        discovered: Vec<DiscoveredWorktree>,
        present: std::collections::HashMap<String, bool>,
    },
    Reserve {
        db_path: String,
        cwd: String,
        worktree_path: String,
        branch: String,
        job_id: String,
        now: String,
        max_count: i64,
        max_bytes: i64,
        retained_statuses: Vec<String>,
    },
    MarkState {
        db_path: String,
        worktree_path: String,
        cwd: String,
        status: String,
        measured_bytes: Option<i64>,
        now: String,
    },
    DeleteCreating {
        db_path: String,
        worktree_path: String,
        cwd: String,
    },
    List {
        db_path: String,
        retained_statuses: Vec<String>,
        job_id: String,
    },
    RecoverClaims {
        db_path: String,
        now: String,
        #[serde(default)]
        alive_job_ids: Vec<String>,
    },
    ReleaseClaim {
        db_path: String,
        worktree_path: String,
        cwd: String,
        job_id: String,
        now: String,
    },
    ClaimRetained {
        db_path: String,
        cwd: String,
        worktree_path: String,
        job_id: String,
        dry_run: bool,
        now: String,
        now_ms: i64,
        #[serde(default)]
        alive_job_ids: Vec<String>,
        #[serde(default)]
        probed_owner: String,
        #[serde(default)]
        probed_status: String,
        path_exists: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredWorktree {
    pub path: String,
    pub branch: String,
    pub job_id: String,
    pub status: String,
    pub measured_bytes: i64,
}

pub fn handle(request: WorktreeRegistryRequest) -> Value {
    match request {
        WorktreeRegistryRequest::Status {
            db_path,
            worktree_path,
            cwd,
        } => match ops::status(&db_path, &worktree_path, &cwd) {
            Ok(status) => serde_json::json!({ "ok": true, "status": status }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::Reconcile {
            db_path,
            cwd,
            now,
            discovered,
            present,
        } => match ops::reconcile(&db_path, &cwd, &now, &discovered, &present) {
            Ok(value) => value,
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::Reserve {
            db_path,
            cwd,
            worktree_path,
            branch,
            job_id,
            now,
            max_count,
            max_bytes,
            retained_statuses,
        } => match ops::reserve(
            &db_path,
            &cwd,
            &worktree_path,
            &branch,
            &job_id,
            &now,
            max_count,
            max_bytes,
            &retained_statuses,
        ) {
            Ok(value) => value,
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::MarkState {
            db_path,
            worktree_path,
            cwd,
            status,
            measured_bytes,
            now,
        } => match ops::mark_state(
            &db_path,
            &worktree_path,
            &cwd,
            &status,
            measured_bytes,
            &now,
        ) {
            Ok(()) => serde_json::json!({ "ok": true }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::DeleteCreating {
            db_path,
            worktree_path,
            cwd,
        } => match ops::delete_creating(&db_path, &worktree_path, &cwd) {
            Ok(()) => serde_json::json!({ "ok": true }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::List {
            db_path,
            retained_statuses,
            job_id,
        } => match ops::list(&db_path, &retained_statuses, &job_id) {
            Ok(rows) => serde_json::json!({ "ok": true, "rows": rows }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::RecoverClaims {
            db_path,
            now,
            alive_job_ids,
        } => match ops::recover_claims(&db_path, &now, &alive_job_ids) {
            Ok(recovered) => serde_json::json!({ "ok": true, "recovered": recovered }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::ReleaseClaim {
            db_path,
            worktree_path,
            cwd,
            job_id,
            now,
        } => match ops::release_claim(&db_path, &worktree_path, &cwd, &job_id, &now) {
            Ok(()) => serde_json::json!({ "ok": true }),
            Err(error) => ops::unavailable(error),
        },
        WorktreeRegistryRequest::ClaimRetained {
            db_path,
            cwd,
            worktree_path,
            job_id,
            dry_run,
            now,
            now_ms,
            alive_job_ids,
            probed_owner,
            probed_status,
            path_exists,
        } => match ops::claim_retained(
            &db_path,
            &cwd,
            &worktree_path,
            &job_id,
            dry_run,
            &now,
            now_ms,
            &alive_job_ids,
            &probed_owner,
            &probed_status,
            path_exists,
        ) {
            Ok(value) => value,
            Err(error) => ops::unavailable(error),
        },
    }
}

#[cfg(test)]
mod dispatch_tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn every_operation_dispatches_without_panicking() {
        let db_path = "Z:\\missing\\bridge-state.sqlite".to_owned();
        let values = [
            handle(WorktreeRegistryRequest::Status {
                db_path: db_path.clone(),
                worktree_path: "p".into(),
                cwd: "c".into(),
            }),
            handle(WorktreeRegistryRequest::Reconcile {
                db_path: db_path.clone(),
                cwd: "c".into(),
                now: "now".into(),
                discovered: Vec::new(),
                present: HashMap::new(),
            }),
            handle(WorktreeRegistryRequest::Reserve {
                db_path: db_path.clone(),
                cwd: "c".into(),
                worktree_path: "p".into(),
                branch: "b".into(),
                job_id: "j".into(),
                now: "now".into(),
                max_count: 1,
                max_bytes: 1,
                retained_statuses: Vec::new(),
            }),
            handle(WorktreeRegistryRequest::MarkState {
                db_path: db_path.clone(),
                worktree_path: "p".into(),
                cwd: "c".into(),
                status: "retained".into(),
                measured_bytes: None,
                now: "now".into(),
            }),
            handle(WorktreeRegistryRequest::DeleteCreating {
                db_path: db_path.clone(),
                worktree_path: "p".into(),
                cwd: "c".into(),
            }),
            handle(WorktreeRegistryRequest::List {
                db_path: db_path.clone(),
                retained_statuses: Vec::new(),
                job_id: String::new(),
            }),
            handle(WorktreeRegistryRequest::RecoverClaims {
                db_path: db_path.clone(),
                now: "now".into(),
                alive_job_ids: Vec::new(),
            }),
            handle(WorktreeRegistryRequest::ReleaseClaim {
                db_path,
                worktree_path: "p".into(),
                cwd: "c".into(),
                job_id: "j".into(),
                now: "now".into(),
            }),
        ];
        assert!(values.iter().all(|value| value["ok"] == false));
    }
}
