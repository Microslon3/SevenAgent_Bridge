use crate::process_identity::{parse_snapshot_filetime, snapshot_filetime};
use std::collections::HashSet;
use std::io::{self, Read, Write};
use std::process;
use std::time::Duration;
use win_custody::{Process, ProcessAccess, WaitOutcome};
use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;

const MAX_BATCH_BYTES: usize = 1024 * 1024;

struct Target {
    pid: u32,
    creation_filetime: u64,
}

pub(crate) fn run(input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut batch = String::new();
    input
        .take((MAX_BATCH_BYTES + 1) as u64)
        .read_to_string(&mut batch)?;
    if batch.len() > MAX_BATCH_BYTES || !batch.ends_with('\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid batch length",
        ));
    }

    // Validate the entire request before opening or terminating any process.
    let mut seen = HashSet::new();
    let targets = batch
        .lines()
        .map(|line| {
            Target::parse(line)
                .filter(|target| seen.insert(target.pid))
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "invalid or duplicate process identity",
                    )
                })
        })
        .collect::<io::Result<Vec<_>>>()?;

    for target in targets {
        writeln!(output, "{} {}", target.terminate(), target.pid)?;
    }
    output.flush()
}

impl Target {
    fn parse(line: &str) -> Option<Self> {
        let (pid, filetime) = line.split_once(',')?;
        if pid.starts_with('0') || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let pid = pid.parse().ok()?;
        let creation_filetime = parse_snapshot_filetime(filetime)?;
        (pid > 4 && pid != process::id()).then_some(Self {
            pid,
            creation_filetime,
        })
    }

    fn terminate(&self) -> &'static str {
        let handle = match Process::open(self.pid, ProcessAccess::Terminate) {
            Ok(handle) => handle,
            Err(error) if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) => {
                return "gone";
            }
            Err(_) => return "failed",
        };
        let Some(filetime) = handle.creation_time().ok().and_then(snapshot_filetime) else {
            return if exited(&handle) { "gone" } else { "failed" };
        };
        // Win32_Process supplies six DMTF fraction digits. Compare at that same
        // precision, then use the very same handle even if the PID changes hands.
        if filetime != self.creation_filetime || exited(&handle) {
            return "gone";
        }
        match handle.terminate(0) {
            Ok(()) => "killed",
            Err(_) if exited(&handle) => "gone",
            Err(_) => "failed",
        }
    }
}

fn exited(handle: &Process) -> bool {
    matches!(handle.wait(Some(Duration::ZERO)), Ok(WaitOutcome::Signaled))
}
