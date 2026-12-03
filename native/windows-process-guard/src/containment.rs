//! Checks a saved quarantine record against stable Windows process handles.

use crate::process_identity::{parse_snapshot_filetime, snapshot_filetime};
use serde_json::Value;
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use win_custody::{Process, ProcessAccess, WaitOutcome};
use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;

const MAX_RECORD_BYTES: usize = 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

struct Evidence<'a> {
    recorded_at: u64,
    processes: HashMap<u32, Option<&'a str>>,
}

pub(crate) fn run(
    args: impl Iterator<Item = OsString>,
    input: impl Read,
    mut output: impl Write,
) -> io::Result<()> {
    let mut args = args.take(3);
    let mut number = || {
        args.next()
            .and_then(|value| value.to_str()?.parse::<u64>().ok())
    };
    let (Some(grace_ms), Some(length), None) = (number(), number(), args.next()) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected quarantine grace and record length",
        ));
    };
    if grace_ms > MAX_SAFE_INTEGER || length == 0 || length > MAX_RECORD_BYTES as u64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid quarantine grace or record length",
        ));
    }
    let mut bytes = Vec::with_capacity(length as usize);
    input.take(length + 1).read_to_end(&mut bytes)?;
    if bytes.len() != length as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete quarantine record",
        ));
    }

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    let now_ms = u64::try_from(now.as_millis()).map_err(io::Error::other)?;
    let possible = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .is_none_or(|record| {
            containment_possible(&record, now_ms, grace_ms, recorded_process_may_be_live)
        });
    writeln!(output, "{}", if possible { "possible" } else { "gone" })?;
    output.flush()
}

fn containment_possible(
    record: &Value,
    now_ms: u64,
    grace_ms: u64,
    mut may_be_live: impl FnMut(u32, Option<u64>) -> bool,
) -> bool {
    let Some(evidence) = Evidence::parse(record) else {
        return true;
    };
    if now_ms < evidence.recorded_at || now_ms - evidence.recorded_at < grace_ms {
        return true;
    }
    evidence
        .processes
        .into_iter()
        .any(|(pid, timestamp)| may_be_live(pid, timestamp.and_then(parse_snapshot_filetime)))
}

impl<'a> Evidence<'a> {
    fn parse(record: &'a Value) -> Option<Self> {
        if !record.get("complete")?.as_bool()? {
            return None;
        }
        let recorded_at = positive_integer(record.get("recordedAt")?, MAX_SAFE_INTEGER)?;
        let pids = record.get("pids")?.as_array()?;
        if pids.is_empty() {
            return None;
        }
        let mut processes = HashMap::new();
        for pid in pids {
            processes.insert(positive_integer(pid, u32::MAX.into())? as u32, None);
        }
        if let Some(identities) = record.get("processes") {
            for identity in identities.as_array()? {
                let pid = positive_integer(identity.get("pid")?, u32::MAX.into())? as u32;
                let created_at = identity.get("createdAt")?.as_str()?;
                let entry = processes.get_mut(&pid)?;
                if created_at
                    .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                    .is_empty()
                    || entry.is_some_and(|prior| prior != created_at)
                {
                    return None;
                }
                *entry = Some(created_at);
            }
        }
        Some(Self {
            recorded_at,
            processes,
        })
    }
}

fn positive_integer(value: &Value, max: u64) -> Option<u64> {
    // Historic JSON records use JavaScript's safe integer semantics.
    let number = value.as_f64()?;
    ((1.0..=max as f64).contains(&number) && number.fract() == 0.0).then_some(number as u64)
}

fn recorded_process_may_be_live(pid: u32, creation_filetime: Option<u64>) -> bool {
    let access = match creation_filetime {
        Some(_) => ProcessAccess::QueryLimitedAndSynchronize,
        None => ProcessAccess::Synchronize,
    };
    let handle = match Process::open(pid, access) {
        Ok(handle) => handle,
        Err(error) => return error.raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32),
    };
    match handle.wait(Some(Duration::ZERO)) {
        Ok(WaitOutcome::Signaled) => false,
        Ok(WaitOutcome::TimedOut) => creation_filetime.is_none_or(|expected| {
            handle
                .creation_time()
                .ok()
                .and_then(snapshot_filetime)
                .is_none_or(|actual| actual == expected)
        }),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn invalid_or_fresh_evidence_never_asks_the_kernel_to_release() {
        for value in [
            json!("not evidence"),
            json!({"complete": false, "pids": [8], "recordedAt": 10}),
            json!({"complete": true, "pids": [0], "recordedAt": 10}),
            json!({"complete": true, "pids": [8], "recordedAt": 90}),
            json!({"complete": true, "pids": [8], "recordedAt": 101}),
            json!({"complete": true, "pids": [8], "recordedAt": 10, "processes": null}),
            json!({"complete": true, "pids": [8], "recordedAt": 10, "processes": [{"pid": 12, "createdAt": "1"}]}),
            json!({"complete": true, "pids": [8], "recordedAt": 10, "processes": [{"pid": 8, "createdAt": "1"}, {"pid": 8, "createdAt": "2"}]}),
        ] {
            assert!(containment_possible(&value, 100, 25, |_, _| panic!(
                "expected a held quarantine"
            )));
        }
    }

    #[test]
    fn keeps_legacy_pid_only_records_and_deduplicates_roots() {
        let value = json!({"complete": true, "pids": [8, 8], "recordedAt": 10});
        let mut probes = Vec::new();
        let possible = containment_possible(&value, 32, 22, |pid, identity| {
            probes.push((pid, identity));
            false
        });
        assert!(!possible);
        assert_eq!(probes, [(8, None)]);
        assert!(containment_possible(&value, 32, 22, |_, _| true));
    }
}
