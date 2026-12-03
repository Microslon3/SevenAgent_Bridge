//! Reads the same process identities as the legacy Win32_Process CIM query.

use chrono::NaiveDateTime;
use serde::Deserialize;
use std::io::{BufWriter, Write, stdout};
use wmi::WMIConnection;

const FILETIME_UNIX_EPOCH_OFFSET_SECONDS: i64 = 11_644_473_600;
const FILETIME_TICKS_PER_SECOND: u64 = 10_000_000;

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ProcessRow {
    process_id: u32,
    parent_process_id: u32,
    creation_date: Option<String>,
}

pub(crate) struct ProcessIdentity {
    pub(crate) pid: u32,
    pub(crate) parent_pid: u32,
    pub(crate) created_at: Option<u64>,
}

fn creation_file_time(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() != 25
        || bytes[14] != b'.'
        || !matches!(bytes[21], b'+' | b'-')
        || !bytes[..14]
            .iter()
            .chain(&bytes[15..21])
            .chain(&bytes[22..])
            .all(u8::is_ascii_digit)
    {
        return None;
    }
    let created = NaiveDateTime::parse_from_str(&value[..14], "%Y%m%d%H%M%S").ok()?;
    // DMTF fractions are six microsecond digits. Keep exact ticks across both providers.
    let micros: u64 = value[15..21].parse().ok()?;
    let offset_minutes: i64 = value[21..].parse().ok()?;
    let seconds = created
        .and_utc()
        .timestamp()
        .checked_sub(offset_minutes * 60)?
        .checked_add(FILETIME_UNIX_EPOCH_OFFSET_SECONDS)?;
    u64::try_from(seconds)
        .ok()?
        .checked_mul(FILETIME_TICKS_PER_SECOND)?
        .checked_add(micros * 10)
}

pub(crate) fn read_processes() -> Result<Vec<ProcessIdentity>, Box<dyn std::error::Error>> {
    let connection = WMIConnection::new()?;
    let rows: Vec<ProcessRow> = connection
        .raw_query("SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process")?;
    Ok(rows
        .into_iter()
        .filter(|row| row.process_id != 0)
        .map(|row| ProcessIdentity {
            pid: row.process_id,
            parent_pid: row.parent_process_id,
            created_at: row.creation_date.as_deref().and_then(creation_file_time),
        })
        .collect())
}

pub(crate) fn write_process_table(include_count: bool) -> Result<(), Box<dyn std::error::Error>> {
    let rows = read_processes()?;
    let mut output = BufWriter::new(stdout().lock());
    for row in &rows {
        if let Some(creation) = row.created_at {
            writeln!(output, "{},{},{creation}", row.pid, row.parent_pid)?;
        } else {
            writeln!(output, "{},{},", row.pid, row.parent_pid)?;
        }
    }
    if include_count {
        writeln!(output, "complete,{}", rows.len())?;
    }
    output.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_exact_utc_ticks_for_fractional_times_and_offsets() {
        let utc = "19700101000000.123456+000";
        let expected = 116_444_736_001_234_560;
        assert_eq!(creation_file_time(utc), Some(expected));
        assert_eq!(
            creation_file_time("19700101010000.123456+060"),
            Some(expected)
        );
        assert_eq!(
            creation_file_time("19691231190000.123456-300"),
            Some(expected)
        );
    }

    #[test]
    fn unidentifiable_timestamps_stay_missing() {
        assert_eq!(creation_file_time(""), None);
        assert_eq!(creation_file_time("20261031033000.******+000"), None);
        assert_eq!(creation_file_time("20261031033000.+12345+000"), None);
        assert_eq!(creation_file_time("20261031033000.123456:000"), None);
        assert_eq!(creation_file_time("16001231235959.999999+000"), None);
    }
}
