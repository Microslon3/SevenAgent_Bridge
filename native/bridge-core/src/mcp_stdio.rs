//! Public newline-delimited MCP stdio endpoint with a Bridge tool backend.

use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

const MAX_REQUEST_BYTES: usize = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const WAIT_INTERVAL: Duration = Duration::from_millis(20);

enum Finished {
    Input(io::Result<()>),
    Output(io::Result<()>),
}

#[derive(Default)]
struct Handshake {
    initialize_id: Option<Value>,
    legacy_ping_supported: bool,
}

impl Handshake {
    fn accept_request(&mut self, frame: &[u8]) -> Option<Value> {
        let request: Value = serde_json::from_slice(frame).ok()?;
        let fields = request.as_object()?;
        if request["jsonrpc"] != "2.0" {
            return None;
        }
        let method = request["method"].as_str()?;
        let id = rpc_id(&request["id"])?;
        if method == "initialize" {
            self.legacy_ping_supported = false;
            self.initialize_id = Some(id.clone());
        }
        // Ping with metadata, parameters or uncommon IDs is handled by the SDK.
        if self.legacy_ping_supported && method == "ping" && fields.len() == 3 {
            return Some(json!({"jsonrpc": "2.0", "id": id, "result": {}}));
        }
        None
    }

    fn observe_response(&mut self, frame: &[u8]) {
        let Some(initialize_id) = &self.initialize_id else {
            return;
        };
        let Ok(response) = serde_json::from_slice::<Value>(frame) else {
            return;
        };
        if response["jsonrpc"] != "2.0" || &response["id"] != initialize_id {
            return;
        }
        self.initialize_id = None;
        self.legacy_ping_supported = response["result"]["serverInfo"].is_object()
            && matches!(
                response["result"]["protocolVersion"].as_str(),
                Some("2024-10-07" | "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")
            );
    }
}

fn rpc_id(value: &Value) -> Option<&Value> {
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    (value.is_string()
        || value
            .as_i64()
            .is_some_and(|number| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&number)))
    .then_some(value)
}

fn read_frame(reader: &mut impl BufRead, frame: &mut Vec<u8>, limit: usize) -> io::Result<bool> {
    frame.clear();
    let count = reader.take((limit + 1) as u64).read_until(b'\n', frame)?;
    if count > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized MCP frame",
        ));
    }
    Ok(frame.last() == Some(&b'\n'))
}

fn lock<T>(mutex: &Mutex<T>) -> io::Result<std::sync::MutexGuard<'_, T>> {
    mutex
        .lock()
        .map_err(|_| io::Error::other("MCP transport lock failed"))
}

fn relay_requests(
    mut input: impl BufRead,
    mut backend: impl Write,
    output: &Mutex<impl Write>,
    handshake: &Mutex<Handshake>,
) -> io::Result<()> {
    let mut frame = Vec::new();
    while read_frame(&mut input, &mut frame, MAX_REQUEST_BYTES)? {
        let reply = lock(handshake)?.accept_request(&frame);
        if let Some(reply) = reply {
            let mut output = lock(output)?;
            serde_json::to_writer(&mut *output, &reply)?;
            output.write_all(b"\n")?;
            output.flush()?;
        } else {
            backend.write_all(&frame)?;
            backend.flush()?;
        }
    }
    Ok(())
}

fn relay_replies(
    mut backend: impl BufRead,
    output: &Mutex<impl Write>,
    handshake: &Mutex<Handshake>,
) -> io::Result<()> {
    let mut frame = Vec::new();
    while read_frame(&mut backend, &mut frame, MAX_RESPONSE_BYTES)? {
        lock(handshake)?.observe_response(&frame);
        let mut output = lock(output)?;
        output.write_all(&frame)?;
        output.flush()?;
    }
    Ok(())
}

pub(super) fn run(node: &Path, script: &Path) -> io::Result<ExitStatus> {
    if !node.is_absolute() || !script.is_absolute() || (cfg!(windows) && !windows_exe(node)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "MCP backend requires absolute executable and script paths",
        ));
    }
    let mut command = Command::new(node);
    if std::env::var_os("CODEX_OPENCODE_RUST_CORE").is_none() {
        command.env("CODEX_OPENCODE_RUST_CORE", std::env::current_exe()?);
    }
    let mut backend = command
        .arg(script)
        .arg("--rust-mcp-backend-v1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let request_pipe = backend.stdin.take().expect("piped backend stdin");
    let reply_pipe = backend.stdout.take().expect("piped backend stdout");
    let handshake = Arc::new(Mutex::new(Handshake::default()));
    let output = Arc::new(Mutex::new(io::stdout()));
    let (finished, events) = mpsc::channel();

    // Do not join the reader of client stdin: a backend crash must end the session
    // even if the client keeps its pipe open.
    {
        let finished = finished.clone();
        let state = handshake.clone();
        let writer = output.clone();
        thread::spawn(move || {
            let result = relay_requests(io::stdin().lock(), request_pipe, &writer, &state);
            let _ = finished.send(Finished::Input(result));
        });
    }
    thread::spawn(move || {
        let result = relay_replies(BufReader::new(reply_pipe), &output, &handshake);
        let _ = finished.send(Finished::Output(result));
    });
    let outcome = finish_backend(&mut backend, events);
    if outcome.is_err() {
        let _ = backend.kill();
        let _ = backend.wait();
    }
    outcome
}

fn windows_exe(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case("exe"))
}

fn finish_backend(backend: &mut Child, events: mpsc::Receiver<Finished>) -> io::Result<ExitStatus> {
    let first = events
        .recv()
        .map_err(|_| io::Error::other("MCP transport workers exited"))?;
    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    let mut output_drained = observe_finish(first)?;
    loop {
        if let Some(status) = backend.try_wait()?
            && output_drained
        {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "MCP backend shutdown timed out",
            ));
        }
        match events.recv_timeout(WAIT_INTERVAL) {
            Ok(event) => output_drained |= observe_finish(event)?,
            Err(mpsc::RecvTimeoutError::Disconnected) => thread::sleep(WAIT_INTERVAL),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

fn observe_finish(event: Finished) -> io::Result<bool> {
    let (result, from_output) = match event {
        Finished::Input(result) => (result, false),
        Finished::Output(result) => (result, true),
    };
    match result {
        Ok(()) => Ok(from_output),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(from_output),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ping_is_local_only_after_the_matching_legacy_initialization() {
        let mut state = Handshake::default();
        let ping = br#"{"jsonrpc":"2.0","id":"p","method":"ping"}"#;
        assert!(state.accept_request(ping).is_none());
        let init = br#"{"jsonrpc":"2.0","id":"i","method":"initialize","params":{}}"#;
        assert!(state.accept_request(init).is_none());
        state.observe_response(br#"{"jsonrpc":"2.0","id":"other","result":{"protocolVersion":"2025-11-25","serverInfo":{}}}"#);
        assert!(state.accept_request(ping).is_none());
        state.observe_response(br#"{"jsonrpc":"2.0","id":"i","result":{"protocolVersion":"2025-11-25","serverInfo":{}}}"#);
        assert_eq!(
            state.accept_request(ping),
            Some(json!({"jsonrpc":"2.0","id":"p","result":{}}))
        );
        assert!(
            state
                .accept_request(br#"{"jsonrpc":"2.0","id":9,"method":"ping","params":{}}"#)
                .is_none()
        );
        assert!(
            state
                .accept_request(br#"{"jsonrpc":"2.0","id":false,"method":"ping"}"#)
                .is_none()
        );

        assert!(state.accept_request(init).is_none());
        state.observe_response(br#"{"jsonrpc":"2.0","id":"i","result":{"protocolVersion":"2026-07-28","serverInfo":{}}}"#);
        assert!(state.accept_request(ping).is_none());
    }

    #[test]
    fn request_framing_keeps_complete_lines_and_bounds_partial_input() {
        let mut frame = Vec::new();
        let mut input = &b"{}\n{}\r\n{"[..];
        assert!(read_frame(&mut input, &mut frame, 4).unwrap());
        assert_eq!(frame, b"{}\n");
        assert!(read_frame(&mut input, &mut frame, 4).unwrap());
        assert_eq!(frame, b"{}\r\n");
        assert!(!read_frame(&mut input, &mut frame, 4).unwrap());
        assert_eq!(
            read_frame(&mut &b"12345"[..], &mut frame, 4)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
    }
}
