//! Transactional sweep and snapshot of the Bridge lock registry.

use std::{fs, io, path::PathBuf, time::Duration};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const BUSY_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockSnapshotRequest {
    database: PathBuf,
    now_ms: i64,
}

#[derive(Serialize)]
pub struct LockRow {
    pub(crate) normalized_path: String,
    pub(crate) owner_agent: String,
    pub(crate) acquisition_origin: Option<String>,
    pub(crate) run_id: String,
    pub(crate) lock_mode: String,
    pub(crate) expires_at: i64,
    pub(crate) created_at: i64,
    pub(crate) cwd: Option<String>,
    pub(crate) task: Option<String>,
    pub(crate) edits_checkout: Option<i64>,
}

/// Sweep expired locks and load the remaining rows from an existing Bridge database.
///
/// The caller completes schema bootstrap before handing off the path. This operation
/// opens an existing file without following a symlink or enabling URI options. Its
/// writes commit with the active snapshot, or roll back together on any error.
pub fn lock_snapshot(
    request: LockSnapshotRequest,
) -> Result<Vec<LockRow>, Box<dyn std::error::Error>> {
    let mut db = open_registry(&request.database, request.now_ms)?;
    Ok(sweep_and_snapshot(&mut db, request.now_ms)?)
}

pub(crate) fn open_registry(
    database: &std::path::Path,
    now_ms: i64,
) -> Result<Connection, Box<dyn std::error::Error>> {
    if !database.is_absolute()
        || !fs::symlink_metadata(database)?.is_file()
        || !(0..=MAX_SAFE_INTEGER).contains(&now_ms)
    {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "invalid lock registry input").into(),
        );
    }
    let db = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(BUSY_TIMEOUT)?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "synchronous", "FULL")?;
    db.pragma_update(None, "secure_delete", true)?;
    Ok(db)
}

fn sweep_and_snapshot(db: &mut Connection, now_ms: i64) -> rusqlite::Result<Vec<LockRow>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    expire_locks(&tx, now_ms)?;
    let rows = active_rows(&tx, now_ms)?;
    tx.commit()?;
    Ok(rows)
}

pub(crate) fn expire_locks(db: &Connection, now_ms: i64) -> rusqlite::Result<()> {
    let expired = {
        let mut query = db.prepare("SELECT DISTINCT run_id FROM locks WHERE expires_at <= ?1")?;
        let ids = query.query_map([now_ms], |row| row.get::<_, String>(0))?;
        ids.collect::<rusqlite::Result<Vec<_>>>()?
    };
    db.execute("DELETE FROM locks WHERE expires_at <= ?1", [now_ms])?;

    if expired.iter().any(|id| !id.is_empty())
        && db
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_job_locks'",
                [],
                |_| Ok(()),
            )
            .optional()?
            .is_some()
    {
        let mut sweep = db.prepare(
            "DELETE FROM queue_job_locks WHERE lock_id = ?1
               AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = queue_job_locks.lock_id)",
        )?;
        for id in expired.iter().filter(|id| !id.is_empty()) {
            sweep.execute([id])?;
        }
    }

    {
        let mut mark_expired = db.prepare(
            "UPDATE runs
               SET status = 'expired', finished_at = COALESCE(finished_at, ?1)
               WHERE run_id = ?2 AND status = 'running'
                 AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.run_id = runs.run_id)",
        )?;
        for id in expired.iter().filter(|id| !id.is_empty()) {
            mark_expired.execute(params![now_ms, id])?;
        }
    }

    Ok(())
}

pub(crate) fn active_rows(db: &Connection, now_ms: i64) -> rusqlite::Result<Vec<LockRow>> {
    let mut query = db.prepare(
        "SELECT normalized_path, owner_agent, acquisition_origin, run_id, lock_mode,
                    expires_at, created_at, cwd, task, edits_checkout
             FROM locks WHERE expires_at > ?1 ORDER BY created_at, run_id, normalized_path",
    )?;
    let mapped = query.query_map([now_ms], |row| {
        let expires_at = safe_integer(row.get(5)?, 5)?;
        let created_at = safe_integer(row.get(6)?, 6)?;
        let edits_checkout = row
            .get::<_, Option<i64>>(9)?
            .map(|number| safe_integer(number, 9))
            .transpose()?;
        Ok(LockRow {
            normalized_path: row.get(0)?,
            owner_agent: row.get(1)?,
            acquisition_origin: row.get(2)?,
            run_id: row.get(3)?,
            lock_mode: row.get(4)?,
            expires_at,
            created_at,
            cwd: row.get(7)?,
            task: row.get(8)?,
            edits_checkout,
        })
    })?;
    mapped.collect()
}

fn safe_integer(number: i64, column: usize) -> rusqlite::Result<i64> {
    if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&number) {
        Ok(number)
    } else {
        Err(rusqlite::Error::IntegralValueOutOfRange(column, number))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE locks (normalized_path TEXT, owner_agent TEXT, acquisition_origin TEXT,
             run_id TEXT, lock_mode TEXT, expires_at INTEGER, created_at INTEGER,
             cwd TEXT, task TEXT, edits_checkout INTEGER);
             CREATE TABLE runs (run_id TEXT PRIMARY KEY, status TEXT, finished_at INTEGER);
             CREATE TABLE queue_job_locks (lock_id TEXT);
             INSERT INTO runs VALUES ('gone','running',NULL), ('mixed','running',NULL),
               ('held','running',NULL), ('finished','completed',5);
             INSERT INTO queue_job_locks VALUES ('gone'), ('mixed'), ('held');
             INSERT INTO locks VALUES
               ('old','builder','manual','gone','write',100,1,NULL,NULL,NULL),
               ('mixed-old','builder','manual','mixed','write',99,2,NULL,NULL,NULL),
               ('zed','builder','manual','mixed','write',200,2,NULL,NULL,0),
               ('alpha','builder','manual','mixed','write',200,2,NULL,NULL,0),
               ('quarantine','reviewer','manual','held','read',9007199254740991,3,NULL,NULL,NULL),
               ('legacy','builder','manual','finished','write',4,4,NULL,NULL,NULL);",
        )
        .unwrap();
        db
    }

    #[test]
    fn expired_runs_and_associations_are_swept_but_survivors_are_ordered() {
        let mut db = fixture();
        let rows = sweep_and_snapshot(&mut db, 100).unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.normalized_path.as_str())
                .collect::<Vec<_>>(),
            ["alpha", "zed", "quarantine"]
        );
        assert_eq!(rows[2].expires_at, MAX_SAFE_INTEGER);
        let gone: (String, i64) = db
            .query_row(
                "SELECT status, finished_at FROM runs WHERE run_id = 'gone'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(gone, ("expired".to_owned(), 100));
        assert_eq!(
            db.query_row(
                "SELECT finished_at FROM runs WHERE run_id='finished'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            5
        );
        assert_eq!(
            db.query_row(
                "SELECT group_concat(lock_id, ',') FROM queue_job_locks",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "mixed,held"
        );
        assert_eq!(sweep_and_snapshot(&mut db, 100).unwrap().len(), rows.len());
    }

    #[test]
    fn a_failed_run_update_rolls_back_lock_and_association_deletions() {
        let mut db = fixture();
        db.execute_batch(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON runs
             BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;",
        )
        .unwrap();
        assert!(sweep_and_snapshot(&mut db, 100).is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM locks", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            6
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM queue_job_locks", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
    }

    #[test]
    fn an_older_database_without_queue_associations_is_supported() {
        let mut db = fixture();
        db.execute_batch("DROP TABLE queue_job_locks").unwrap();
        assert_eq!(sweep_and_snapshot(&mut db, 100).unwrap().len(), 3);
    }

    #[test]
    fn numeric_overflow_rejects_the_snapshot_and_rolls_back() {
        let mut db = fixture();
        db.execute(
            "UPDATE locks SET created_at = ? WHERE run_id = 'mixed' AND expires_at > 100",
            [MAX_SAFE_INTEGER + 1],
        )
        .unwrap();
        assert!(sweep_and_snapshot(&mut db, 100).is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM locks", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            6
        );
    }
}
