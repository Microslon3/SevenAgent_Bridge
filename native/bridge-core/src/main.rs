//! Native operations used by the Bridge runtime.

#![forbid(unsafe_code)]

mod mcp_stdio;
mod resident;

use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;

const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;
type OperationError = Box<dyn std::error::Error>;

#[derive(Clone, Copy)]
enum Operation {
    OpenCodeMetrics,
    GitPatch,
    ValidationAdmission,
    ToolsCatalog,
    LockSnapshot,
    LockMutation,
    QueueOwnership,
    QueueHeartbeat,
    QueueRecovery,
}

impl Operation {
    fn from_flag(flag: &str) -> Option<Self> {
        match flag {
            "--opencode-metrics-v1" => Some(Self::OpenCodeMetrics),
            "--git-patch-v1" => Some(Self::GitPatch),
            "--validation-admission-v1" => Some(Self::ValidationAdmission),
            "--tools-catalog-v1" => Some(Self::ToolsCatalog),
            "--lock-snapshot-v1" => Some(Self::LockSnapshot),
            "--lock-mutation-v1" => Some(Self::LockMutation),
            "--queue-ownership-v1" => Some(Self::QueueOwnership),
            "--queue-heartbeat-v1" => Some(Self::QueueHeartbeat),
            "--queue-recovery-v1" => Some(Self::QueueRecovery),
            _ => None,
        }
    }

    fn from_opcode(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::OpenCodeMetrics),
            2 => Some(Self::GitPatch),
            3 => Some(Self::ValidationAdmission),
            4 => Some(Self::ToolsCatalog),
            5 => Some(Self::LockSnapshot),
            6 => Some(Self::LockMutation),
            9 => Some(Self::QueueOwnership),
            10 => Some(Self::QueueHeartbeat),
            11 => Some(Self::QueueRecovery),
            _ => None,
        }
    }

    fn write(self, input: &[u8], output: impl Write) -> Result<(), OperationError> {
        match self {
            Self::OpenCodeMetrics => {
                let events = serde_json::from_slice(input)?;
                let metrics = bridge_core::open_code_metrics(events).ok_or("metrics overflow")?;
                serde_json::to_writer(output, &metrics)?;
            }
            Self::GitPatch => {
                let patch = std::str::from_utf8(input)?;
                let analysis =
                    bridge_core::git_patch::analyze_git_patch(patch).ok_or("stat exceeds limit")?;
                serde_json::to_writer(output, &analysis)?;
            }
            Self::ValidationAdmission => {
                let request = serde_json::from_slice(input)?;
                let admission = bridge_core::validation_command::admit_validation_command(request);
                serde_json::to_writer(output, &admission)?;
            }
            Self::ToolsCatalog => {
                let request = serde_json::from_slice(input)?;
                let tools = bridge_core::tools_catalog::advertise_tools(request);
                serde_json::to_writer(output, &tools)?;
            }
            Self::LockMutation => {
                bridge_core::lock_mutation::write_reply(serde_json::from_slice(input)?, output)?;
            }
            Self::QueueOwnership => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_ownership::apply_queue_ownership(request)?;
                serde_json::to_writer(output, &outcome)?;
            }
            Self::LockSnapshot => {
                let request = serde_json::from_slice(input)?;
                let rows = bridge_core::lock_snapshot::lock_snapshot(request)?;
                serde_json::to_writer(output, &rows)?;
            }
            Self::QueueRecovery => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_recovery::recover_queue(request)?;
                serde_json::to_writer(output, &outcome)?;
            }
            Self::QueueHeartbeat => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_heartbeat::heartbeat_queue(request)?;
                serde_json::to_writer(output, &outcome)?;
            }
        }
        Ok(())
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [flag, node, script] = args.as_slice()
        && flag == "--mcp-stdio-v1"
    {
        return match mcp_stdio::run(Path::new(node), Path::new(script)) {
            Ok(status) => ExitCode::from(
                status
                    .code()
                    .and_then(|code| u8::try_from(code).ok())
                    .unwrap_or(1),
            ),
            Err(error) => {
                eprintln!("Bridge MCP stdio terminated ({:?}).", error.kind());
                ExitCode::FAILURE
            }
        };
    }
    let [flag] = args.as_slice() else {
        return ExitCode::from(2);
    };
    let Some(flag) = flag.to_str() else {
        return ExitCode::from(2);
    };
    let result = if flag == "--serve-v1" {
        resident::serve(io::stdin().lock(), io::stdout().lock())
    } else if let Some(operation) = Operation::from_flag(flag) {
        run_once(operation)
    } else {
        return ExitCode::from(2);
    };
    if result.is_err() {
        // Keep sensitive input-derived values off both streams after a failed operation.
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn run_once(operation: Operation) -> Result<(), OperationError> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take((MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut input)?;
    if input.len() > MAX_INPUT_BYTES {
        return Err("input exceeds the byte limit".into());
    }
    let mut output = io::stdout().lock();
    operation.write(&input, &mut output)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}
