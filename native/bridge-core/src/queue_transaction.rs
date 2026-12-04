//! Serialize a queue mutation with its durable, replayable acknowledgement.

use std::{
    fs, io,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Serialize, de::DeserializeOwned};

pub(crate) const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const BUSY_TIMEOUT: Duration = Duration::from_secs(1);

pub(crate) fn apply<T>(
    path: &Path,
    attempt_id: &str,
    unavailable: T,
    operation: impl FnOnce(&Connection) -> Result<T, Box<dyn std::error::Error>>,
) -> Result<T, Box<dyn std::error::Error>>
where
    T: Serialize + DeserializeOwned,
{
    let mut db = open_queue_database(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let ticket = tx
        .query_row(
            "SELECT deadline_ms, result_json FROM queue_native_operations WHERE attempt_id = ?1",
            [attempt_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((deadline, existing)) = ticket else {
        return Ok(unavailable);
    };
    if let Some(existing) = existing {
        return Ok(serde_json::from_str(&existing)?);
    }
    if now_ms()? >= deadline {
        return Ok(unavailable);
    }
    let outcome = operation(&tx)?;
    if now_ms()? >= deadline {
        return Ok(unavailable);
    }
    tx.execute(
        "UPDATE queue_native_operations SET result_json = ?1 WHERE attempt_id = ?2",
        params![serde_json::to_string(&outcome)?, attempt_id],
    )?;
    tx.commit()?;
    Ok(outcome)
}

fn open_queue_database(path: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    if !path.is_absolute() || !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid queue database").into());
    }
    let db = Connection::open_with_flags(
        path,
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

fn now_ms() -> Result<i64, Box<dyn std::error::Error>> {
    Ok(i64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}
