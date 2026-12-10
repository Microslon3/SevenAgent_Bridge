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
    QueueOwnership,
    QueueHeartbeat,
    QueueRecovery,
    ProviderRoute,
    PathScope,
    ScopeContract,
    QueueRetry,
    OpenCodeStream,
    QueueRequeue,
    PipelineStore,
    StateSchema,
    StatePrune,
    WorktreePolicy,
    WorktreeRegistry,
    DirectRunAudit,
    StateCrypto,
    WorktreeFiles,
}

impl Operation {
    fn from_flag(flag: &str) -> Option<Self> {
        match flag {
            "--opencode-metrics-v1" => Some(Self::OpenCodeMetrics),
            "--git-patch-v1" => Some(Self::GitPatch),
            "--validation-admission-v1" => Some(Self::ValidationAdmission),
            "--tools-catalog-v1" => Some(Self::ToolsCatalog),
            "--queue-ownership-v1" => Some(Self::QueueOwnership),
            "--queue-heartbeat-v1" => Some(Self::QueueHeartbeat),
            "--queue-recovery-v1" => Some(Self::QueueRecovery),
            "--provider-route-v1" | "--provider-route-v2" => Some(Self::ProviderRoute),
            "--path-scope-v1" => Some(Self::PathScope),
            "--scope-contract-v1" => Some(Self::ScopeContract),
            "--queue-retry-v1" => Some(Self::QueueRetry),
            "--opencode-stream-v1" => Some(Self::OpenCodeStream),
            "--queue-requeue-v2" => Some(Self::QueueRequeue),
            "--pipeline-store-v2" => Some(Self::PipelineStore),
            "--state-schema-v1" => Some(Self::StateSchema),
            "--state-prune-v1" | "--state-prune-v2" => Some(Self::StatePrune),
            "--worktree-policy-v1" => Some(Self::WorktreePolicy),
            "--worktree-registry-v1" => Some(Self::WorktreeRegistry),
            "--direct-run-audit-v1" => Some(Self::DirectRunAudit),
            "--state-crypto-v1" => Some(Self::StateCrypto),
            "--worktree-files-v1" => Some(Self::WorktreeFiles),
            _ => None,
        }
    }

    fn from_opcode(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::OpenCodeMetrics),
            2 => Some(Self::GitPatch),
            3 => Some(Self::ValidationAdmission),
            4 => Some(Self::ToolsCatalog),
            9 => Some(Self::QueueOwnership),
            10 => Some(Self::QueueHeartbeat),
            11 => Some(Self::QueueRecovery),
            12 | 26 => Some(Self::ProviderRoute),
            13 => Some(Self::PathScope),
            14 => Some(Self::ScopeContract),
            15 => Some(Self::QueueRetry),
            16 => Some(Self::OpenCodeStream),
            17 => Some(Self::QueueRequeue),
            18 => Some(Self::PipelineStore),
            19 => Some(Self::StateSchema),
            20 | 27 => Some(Self::StatePrune),
            21 => Some(Self::WorktreePolicy),
            22 => Some(Self::WorktreeRegistry),
            23 => Some(Self::DirectRunAudit),
            24 => Some(Self::StateCrypto),
            25 => Some(Self::WorktreeFiles),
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
            Self::QueueOwnership => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_ownership::apply_queue_ownership(request)?;
                serde_json::to_writer(output, &outcome)?;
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
            Self::ProviderRoute => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::provider_route::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::PathScope => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::path_scope::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::ScopeContract => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::scope_contract::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::QueueRetry => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_retry::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::OpenCodeStream => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::opencode_stream::inspect(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::QueueRequeue => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::queue_requeue::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::PipelineStore => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::pipeline_store::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::StateSchema => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::state_schema::apply(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::StatePrune => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::state_prune::prune(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::WorktreePolicy => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::worktree_policy::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::WorktreeRegistry => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::worktree_registry::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::DirectRunAudit => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::direct_run_audit::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::StateCrypto => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::state_crypto::handle(request);
                serde_json::to_writer(output, &outcome)?;
            }
            Self::WorktreeFiles => {
                let request = serde_json::from_slice(input)?;
                let outcome = bridge_core::worktree_files::handle(request);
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
