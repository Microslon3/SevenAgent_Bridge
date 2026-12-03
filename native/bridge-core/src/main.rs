//! Native operations used by the Bridge runtime.

#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::process::ExitCode;

const MAX_METRICS_INPUT_BYTES: u64 = 8 * 1024 * 1024;

fn main() -> ExitCode {
    if std::env::args_os().skip(1).ne(["--opencode-metrics-v1"]) {
        return ExitCode::from(2);
    }

    if write_metrics().is_err() {
        // Event-derived values may be sensitive. Keep diagnostics off both output streams.
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn write_metrics() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_METRICS_INPUT_BYTES + 1)
        .read_to_end(&mut input)?;
    if input.len() as u64 > MAX_METRICS_INPUT_BYTES {
        return Err("metrics input exceeds the byte limit".into());
    }
    let events = serde_json::from_slice(&input)?;
    let metrics = bridge_core::open_code_metrics(events).ok_or("metrics overflow")?;
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &metrics)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}
