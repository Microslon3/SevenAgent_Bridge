//! Transactional acquisition, release and renewal of durable Bridge locks.

use std::{
    collections::HashMap,
    io::Write,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, ErrorCode, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::lock_snapshot::{LockRow, MAX_SAFE_INTEGER, active_rows, expire_locks, open_registry};

type OperationError = Box<dyn std::error::Error>;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Request {
    Probe,
    Acquire {
        database: PathBuf,
        now_ms: i64,
        lock: Box<AcquireLock>,
    },
    Release {
        database: PathBuf,
        now_ms: i64,
        run_id: String,
        token_sha256: String,
        paths: Vec<String>,
    },
    Renew {
        database: PathBuf,
        now_ms: i64,
        run_id: String,
        token_sha256: String,
        expires_at: i64,
        path_count: usize,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquireLock {
    run_id: String,
    agent: String,
    owner_agent: String,
    origin: String,
    token_sha256: String,
    task_sha256: String,
    cwd: String,
    lock_type: String,
    paths: Vec<String>,
    expires_at: i64,
    edits_checkout: bool,
    fold_case: bool,
    integration_gate: Option<IntegrationGate>,
    queue_owner: Option<QueueOwner>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntegrationGate {
    cwd: String,
    resolved_statuses: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueOwner {
    job_id: String,
    owner_instance_id: String,
    owner_generation: String,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Reply {
    Supported,
    Compatibility,
    Acquired {
        rows: Vec<LockRow>,
    },
    Conflict {
        rows: Vec<LockRow>,
    },
    IntegrationBlocked {
        operation_id: String,
        status: String,
    },
    QueueOwnershipLost,
    Released {
        rows: Vec<LockRow>,
    },
    Unmatched,
    Renewed,
    Quarantined,
    Lost,
}

/// Encode a reply before committing, so a failed row conversion leaves the mutation rolled back.
pub fn write_reply(request: Request, mut output: impl Write) -> Result<(), OperationError> {
    let (database, now) = match &request {
        Request::Probe => return Ok(serde_json::to_writer(output, &Reply::Supported)?),
        Request::Acquire {
            database, now_ms, ..
        }
        | Request::Release {
            database, now_ms, ..
        }
        | Request::Renew {
            database, now_ms, ..
        } => (database, *now_ms),
    };
    let mut db = open_registry(database, now)?;
    let tx = match db.transaction_with_behavior(TransactionBehavior::Immediate) {
        Ok(tx) => tx,
        Err(error)
            if matches!(
                error.sqlite_error_code(),
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
            ) =>
        {
            return Ok(serde_json::to_writer(output, &Reply::Compatibility)?);
        }
        Err(error) => return Err(error.into()),
    };
    let reply = match request {
        Request::Acquire { lock, .. } => acquire(&tx, now, &lock)?,
        Request::Release {
            run_id,
            token_sha256,
            paths,
            ..
        } => release(&tx, now, &run_id, &token_sha256, &paths)?,
        Request::Renew {
            run_id,
            token_sha256,
            expires_at,
            path_count,
            ..
        } => {
            let at_write =
                i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
            renew(
                &tx,
                now.max(at_write),
                &run_id,
                &token_sha256,
                expires_at,
                path_count,
            )?
        }
        Request::Probe => unreachable!(),
    };
    let encoded = serde_json::to_vec(&reply)?;
    if encoded.len() > 30 * 1024 * 1024 {
        return Err("lock reply exceeds the byte limit".into());
    }
    if matches!(
        reply,
        Reply::Acquired { .. } | Reply::Released { .. } | Reply::Renewed
    ) {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    output.write_all(&encoded)?;
    Ok(())
}

fn acquire(db: &Connection, now: i64, lock: &AcquireLock) -> Result<Reply, OperationError> {
    if lock.paths.is_empty() || !(now..MAX_SAFE_INTEGER).contains(&lock.expires_at) {
        return Ok(Reply::Compatibility);
    }
    if let Some(gate) = &lock.integration_gate {
        let resolved = serde_json::to_string(&gate.resolved_statuses)?;
        let blocked = db
            .query_row(
                "SELECT operation_id, status FROM integration_operations
             WHERE cwd = ?1 AND status NOT IN (SELECT value FROM json_each(?2))
             ORDER BY updated_at, operation_id LIMIT 1",
                params![gate.cwd, resolved],
                |row| {
                    Ok(Reply::IntegrationBlocked {
                        operation_id: row.get(0)?,
                        status: row.get(1)?,
                    })
                },
            )
            .optional()?;
        if let Some(reply) = blocked {
            return Ok(reply);
        }
    }

    expire_locks(db, now)?;
    let rows = active_rows(db, now)?;
    match has_conflict(lock, &rows) {
        None => return Ok(Reply::Compatibility),
        Some(true) => return Ok(Reply::Conflict { rows }),
        Some(false) => {}
    }

    db.execute(
        "INSERT INTO runs (run_id, agent, status, lock_mode, started_at, finished_at)
         VALUES (?1, ?2, 'running', ?3, ?4, NULL)",
        params![lock.run_id, lock.agent, lock.lock_type, now],
    )?;
    let mut insert = db.prepare(
        "INSERT INTO locks (normalized_path, owner_agent, acquisition_origin, run_id, token,
            lock_mode, expires_at, created_at, cwd, task, edits_checkout)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
    )?;
    for path in &lock.paths {
        insert.execute(params![
            path,
            lock.owner_agent,
            lock.origin,
            lock.run_id,
            lock.token_sha256,
            lock.lock_type,
            lock.expires_at,
            now,
            lock.cwd,
            lock.task_sha256,
            lock.edits_checkout,
        ])?;
    }
    if let Some(owner) = &lock.queue_owner {
        let owns_job = db.query_row(
            "SELECT 1 FROM opencode_jobs
             WHERE job_id = ?1 AND owner_instance_id = ?2 AND owner_generation = ?3
               AND owner_generation <> '' AND status IN ('running','validating','reviewing','testing')
               AND (cancellation_requested_at IS NULL OR cancellation_requested_at = '')",
            params![owner.job_id, owner.owner_instance_id, owner.owner_generation],
            |_| Ok(()),
        ).optional()?.is_some();
        if !owns_job || lock.origin != "internal" {
            return Ok(Reply::QueueOwnershipLost);
        }
        db.execute(
            "INSERT INTO queue_job_locks (lock_id, job_id, owner_generation) VALUES (?1, ?2, ?3)",
            params![lock.run_id, owner.job_id, owner.owner_generation],
        )?;
    }

    Ok(Reply::Acquired {
        rows: active_rows(db, now)?,
    })
}

fn comparison_path(value: &str, fold_case: bool) -> Option<String> {
    // Older rows can predate today's path normalization. Preserve the JS normalization
    // rules for those rows by refusing the native transaction before committing anything.
    if value.is_empty()
        || value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') != value
        || value.contains('\\')
        || value.contains("//")
        || value.starts_with("./")
        || value.contains("/./")
        || value.ends_with("/.")
        || (value != "/" && value.ends_with('/'))
        || value.ends_with("/**")
    {
        return None;
    }
    Some(if fold_case {
        value.to_lowercase()
    } else {
        value.to_owned()
    })
}

fn has_conflict(request: &AcquireLock, rows: &[LockRow]) -> Option<bool> {
    let request_paths = request
        .paths
        .iter()
        .map(|path| comparison_path(path, request.fold_case))
        .collect::<Option<Vec<_>>>()?;
    let mut groups = HashMap::new();
    for row in rows {
        let path = comparison_path(&row.normalized_path, request.fold_case)?;
        let first = *groups.entry(row.run_id.as_str()).or_insert(row);
        if request.lock_type == "read" && first.lock_mode == "read" {
            continue;
        }
        let integration =
            request.lock_type == "serial_integration" || first.lock_mode == "serial_integration";
        let worktree_writer = (request.lock_type == "write" && !request.edits_checkout)
            || (first.lock_mode == "write" && first.edits_checkout == Some(0));
        if (integration && !worktree_writer)
            || request_paths.iter().any(|wanted| {
                wanted == "."
                    || path == "."
                    || wanted == &path
                    || descendant(wanted, &path)
                    || descendant(&path, wanted)
            })
        {
            return Some(true);
        }
    }
    Some(false)
}

fn descendant(path: &str, parent: &str) -> bool {
    path.strip_prefix(parent)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn release(
    db: &Connection,
    now: i64,
    run: &str,
    token: &str,
    paths: &[String],
) -> Result<Reply, OperationError> {
    let changes = if paths.is_empty() {
        db.execute(
            "DELETE FROM locks WHERE run_id = ?1 AND token = ?2",
            params![run, token],
        )?
    } else {
        let mut delete = db.prepare(
            "DELETE FROM locks WHERE run_id = ?1 AND token = ?2 AND normalized_path = ?3",
        )?;
        let mut removed = 0;
        for path in paths {
            removed += delete.execute(params![run, token, path])?;
        }
        removed
    };
    if changes == 0 {
        return Ok(Reply::Unmatched);
    }
    let remaining = db
        .query_row(
            "SELECT 1 FROM locks WHERE run_id = ?1 LIMIT 1",
            [run],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !remaining {
        db.execute(
            "UPDATE runs SET status = 'released', finished_at = ?1 WHERE run_id = ?2",
            params![now, run],
        )?;
        db.execute("DELETE FROM queue_job_locks WHERE lock_id = ?1", [run])?;
    }
    expire_locks(db, now)?;
    Ok(Reply::Released {
        rows: active_rows(db, now)?,
    })
}

fn renew(
    db: &Connection,
    now: i64,
    run: &str,
    token: &str,
    expires: i64,
    count: usize,
) -> Result<Reply, OperationError> {
    if expires <= now {
        return Ok(Reply::Lost);
    }
    if expires >= MAX_SAFE_INTEGER || count == 0 {
        return Ok(Reply::Compatibility);
    }
    let changed = db.execute(
        "UPDATE locks SET expires_at = ?1 WHERE run_id = ?2 AND token = ?3
           AND expires_at > ?4 AND expires_at <> ?5",
        params![expires, run, token, now, MAX_SAFE_INTEGER],
    )?;
    if changed == count {
        return Ok(Reply::Renewed);
    }
    if changed == 0
        && db
            .query_row(
                "SELECT 1 FROM locks WHERE run_id = ?1 AND token = ?2 AND expires_at = ?3 LIMIT 1",
                params![run, token, MAX_SAFE_INTEGER],
                |_| Ok(()),
            )
            .optional()?
            .is_some()
    {
        return Ok(Reply::Quarantined);
    }
    // A partial renewal cannot maintain the lease, so its update rolls back.
    Ok(Reply::Lost)
}
