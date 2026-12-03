//! Native operations used by the Bridge runtime.

#![forbid(unsafe_code)]

use serde::Serialize;
use std::io::{self, Read, Write};
use std::process::ExitCode;

const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;
type OperationError = Box<dyn std::error::Error>;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let operation = match args.as_slice() {
        [operation] => operation.to_str(),
        _ => None,
    };
    let result = match operation {
        Some("--opencode-metrics-v1") => write_metrics(),
        Some("--git-patch-v1") => write_git_patch(),
        Some("--validation-admission-v1") => write_validation_admission(),
        _ => return ExitCode::from(2),
    };
    if result.is_err() {
        // Keep sensitive input-derived values off both streams after a failed operation.
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn read_input() -> Result<Vec<u8>, OperationError> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_INPUT_BYTES + 1)
        .read_to_end(&mut input)?;
    if input.len() as u64 > MAX_INPUT_BYTES {
        return Err("input exceeds the byte limit".into());
    }
    Ok(input)
}

fn write_json(result: impl Serialize) -> Result<(), OperationError> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &result)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn write_metrics() -> Result<(), OperationError> {
    let events = serde_json::from_slice(&read_input()?)?;
    let metrics = bridge_core::open_code_metrics(events).ok_or("metrics overflow")?;
    write_json(metrics)
}

fn write_git_patch() -> Result<(), OperationError> {
    let input = read_input()?;
    let patch = std::str::from_utf8(&input)?;
    let analysis = bridge_core::git_patch::analyze_git_patch(patch).ok_or("stat exceeds limit")?;
    write_json(analysis)
}

fn write_validation_admission() -> Result<(), OperationError> {
    let request = serde_json::from_slice(&read_input()?)?;
    write_json(bridge_core::validation_command::admit_validation_command(
        request,
    ))
}
