// Launch the shared offline fixture with stdio inherited, without a Windows shell.
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    let executable = std::env::current_exe().expect("benchmark fixture location");
    let script = executable.with_file_name("fake-opencode.cjs");
    let status = Command::new(env!("BRIDGE_BENCH_NODE"))
        .arg(script)
        .args(std::env::args_os().skip(1))
        .status();
    match status {
        Ok(status) => ExitCode::from(u8::try_from(status.code().unwrap_or(1)).unwrap_or(1)),
        Err(_) => ExitCode::FAILURE,
    }
}
