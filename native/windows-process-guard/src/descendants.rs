//! Builds durable containment evidence from one Windows process snapshot.

use crate::process_identity::UNIX_EPOCH_FILETIME;
use crate::process_snapshot::{ProcessIdentity, read_processes};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::io::{self, Write};

const MAX_DESCENDANTS: usize = 4096;

#[derive(Serialize)]
struct Descendants {
    ok: bool,
    pids: Vec<u32>,
    processes: Vec<RecordedProcess>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordedProcess {
    pid: u32,
    created_at: String,
}

pub(crate) fn run(
    args: impl Iterator<Item = OsString>,
    mut output: impl Write,
) -> Result<(), Box<dyn std::error::Error>> {
    let pids = args
        .take(MAX_DESCENDANTS + 2)
        .map(|value| {
            value
                .to_str()
                .and_then(|value| value.parse::<u32>().ok())
                .filter(|&pid| pid != 0)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid process ID"))
        })
        .collect::<io::Result<Vec<_>>>()?;
    let [caller, roots @ ..] = pids.as_slice() else {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "missing caller process ID").into(),
        );
    };
    if roots.is_empty() || roots.len() > MAX_DESCENDANTS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid number of root processes",
        )
        .into());
    }
    let evidence = capture(read_processes()?, *caller, roots, std::process::id())?;
    serde_json::to_writer(&mut output, &evidence)?;
    output.flush()?;
    Ok(())
}

fn capture(
    rows: Vec<ProcessIdentity>,
    caller: u32,
    roots: &[u32],
    probe: u32,
) -> io::Result<Descendants> {
    let mut creation_times = HashMap::with_capacity(rows.len());
    let mut children = HashMap::<u32, Vec<u32>>::new();
    for row in rows {
        if creation_times.insert(row.pid, row.created_at).is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "duplicate process in snapshot",
            ));
        }
        if row.pid != row.parent_pid && row.pid != probe {
            children.entry(row.parent_pid).or_default().push(row.pid);
        }
    }
    if !creation_times.contains_key(&caller) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "caller missing from process snapshot",
        ));
    }

    let mut visited: HashSet<_> = roots.iter().copied().collect();
    let mut pending = VecDeque::from(roots.to_vec());
    let mut pids = Vec::new();
    let mut ok = true;
    'walk: while let Some(parent) = pending.pop_front() {
        for &child in children.get(&parent).into_iter().flatten() {
            if !visited.insert(child) {
                continue;
            }
            if pids.len() == MAX_DESCENDANTS {
                ok = false;
                break 'walk;
            }
            pids.push(child);
            pending.push_back(child);
        }
    }
    let processes = roots
        .iter()
        .chain(&pids)
        .map(|&pid| {
            let created_at = creation_times
                .get(&pid)
                .copied()
                .flatten()
                .filter(|ticks| (UNIX_EPOCH_FILETIME..=i64::MAX as u64).contains(ticks))
                .map(|ticks| ticks.to_string())
                .unwrap_or_default();
            RecordedProcess { pid, created_at }
        })
        .collect();
    Ok(Descendants {
        ok,
        pids,
        processes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(pid: u32, parent_pid: u32) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            parent_pid,
            created_at: Some(UNIX_EPOCH_FILETIME + u64::from(pid) * 10),
        }
    }

    #[test]
    fn walks_nested_processes_once_and_keeps_unidentified_roots() -> io::Result<()> {
        let rows = vec![row(10, 30), row(20, 10), row(30, 20), row(99, 10)];
        let result = capture(rows, 10, &[10, 50], 99)?;
        assert!(result.ok);
        assert_eq!(result.pids, [20, 30]);
        assert_eq!(
            result.processes[0].created_at,
            (UNIX_EPOCH_FILETIME + 100).to_string()
        );
        assert_eq!(result.processes[1].pid, 50);
        assert_eq!(result.processes[1].created_at, "");
        Ok(())
    }

    #[test]
    fn incomplete_snapshot_cannot_be_used_as_complete_evidence() -> io::Result<()> {
        assert!(capture(vec![row(10, 0), row(10, 2)], 10, &[10], 99).is_err());
        assert!(capture(vec![row(10, 0)], 11, &[10], 99).is_err());
        let last = 100 + MAX_DESCENDANTS as u32;
        let rows = |last| {
            std::iter::once(row(10, 0))
                .chain((101..=last).map(|pid| row(pid, 10)))
                .collect()
        };
        assert!(capture(rows(last), 10, &[10], 99)?.ok);
        let limited = capture(rows(last + 1), 10, &[10], 99)?;
        assert!(!limited.ok);
        assert_eq!(limited.pids.len(), MAX_DESCENDANTS);
        Ok(())
    }
}
