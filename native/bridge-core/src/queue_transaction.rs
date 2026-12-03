//! Serialize a queue mutation with its durable, replayable acknowledgement.

use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Serialize, de::DeserializeOwned};

use crate::lock_snapshot::open_registry;

pub(crate) fn apply<T>(
    path: &Path,
    attempt_id: &str,
    unavailable: T,
    operation: impl FnOnce(&Connection) -> Result<T, Box<dyn std::error::Error>>,
) -> Result<T, Box<dyn std::error::Error>>
where
    T: Serialize + DeserializeOwned,
{
    let mut db = open_registry(path, i64::try_from(now_ms()?)?)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let ticket = tx
        .query_row(
            "SELECT deadline_ms, result_json FROM queue_native_operations WHERE attempt_id = ?1",
            [attempt_id],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, Option<String>>(1)?)),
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

fn now_ms() -> Result<u64, Box<dyn std::error::Error>> {
    Ok(u64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}
