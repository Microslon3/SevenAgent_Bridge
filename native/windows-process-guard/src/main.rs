//! Runs one Windows payload in a kill-on-close Job Object.

#![forbid(unsafe_code)]

#[cfg(windows)]
mod containment;
#[cfg(windows)]
mod descendants;
#[cfg(windows)]
mod dispatch;
#[cfg(windows)]
mod job_drain;
#[cfg(windows)]
mod process_identity;
#[cfg(windows)]
mod process_snapshot;
#[cfg(windows)]
mod timers;
#[cfg(windows)]
mod verified_termination;

#[cfg(windows)]
fn main() {
    use bridge_windows_process_guard::parse_payload;
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::sync::mpsc;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use std::{env, io, process, thread};
    use timers::{Expiry, Timers};
    use win_custody::{Job, JobLimits, Launch};

    const GUARD_FAILURE: i32 = 125;
    const CANCELLED: u32 = 130;
    const MAX_TIMER_MS: u64 = 2_147_000_000;
    const MAX_DEADLINE_MS: u64 = 9_007_199_254_740_991;

    enum Event {
        Terminate,
        Heartbeat(u64),
        TimerExpired(Expiry),
        OwnerGone,
        PayloadInputClosed,
        PayloadExited(io::Result<u32>),
    }

    fn wall_ms() -> io::Result<u64> {
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?;
        u64::try_from(time.as_millis()).map_err(io::Error::other)
    }

    fn read_owner_event(mut input: impl Read) -> Event {
        let mut command = [0];
        match input.read_exact(&mut command) {
            Ok(()) if command == [b'C'] => Event::Terminate,
            Ok(()) if command == [b'H'] => {
                let mut deadline = [0; 8];
                if input.read_exact(&mut deadline).is_ok() {
                    let deadline = u64::from_le_bytes(deadline);
                    if deadline > 0 && deadline <= MAX_DEADLINE_MS {
                        return Event::Heartbeat(deadline);
                    }
                }
                Event::OwnerGone
            }
            _ => Event::OwnerGone,
        }
    }

    fn wait_for_exit(events: mpsc::Receiver<Event>, mut timers: Timers) -> io::Result<Event> {
        use mpsc::RecvTimeoutError::{Disconnected, Timeout};
        loop {
            let event = match timers.remaining(Instant::now(), wall_ms()?) {
                Some((expiry, Duration::ZERO)) => return Ok(Event::TimerExpired(expiry)),
                // Recheck the absolute lease deadline if wall time jumps forward.
                Some((_, delay)) => events.recv_timeout(delay.min(Duration::from_secs(1))),
                None => events.recv().map_err(|_| Disconnected),
            };
            match event {
                Ok(Event::Heartbeat(deadline)) => {
                    if let Err(expiry) = timers.heartbeat(deadline, Instant::now(), wall_ms()?) {
                        return Ok(Event::TimerExpired(expiry));
                    }
                }
                Ok(event) => return Ok(event),
                Err(Disconnected) => return Ok(Event::OwnerGone),
                Err(Timeout) => continue,
            }
        }
    }

    fn fail(message: impl std::fmt::Display) -> ! {
        eprintln!("bridge-windows-process-guard: {message}");
        process::exit(GUARD_FAILURE);
    }

    struct LaunchStatus {
        pipe: File,
        token: [u8; 32],
    }

    impl LaunchStatus {
        fn report(&mut self, message: std::fmt::Arguments<'_>) -> io::Result<()> {
            self.pipe.write_all(&self.token)?;
            writeln!(self.pipe, " {message}")
        }
    }

    fn fail_launch(status: &mut LaunchStatus, code: &str, message: impl std::fmt::Display) -> ! {
        if let Err(error) = status.report(format_args!("failed:{code}")) {
            fail(format_args!(
                "cannot report launch failure ({message}): {error}"
            ));
        }
        fail(message);
    }

    fn spawn_error_code(error: &io::Error) -> &'static str {
        match error.kind() {
            io::ErrorKind::NotFound => "ENOENT",
            io::ErrorKind::PermissionDenied => "EACCES",
            io::ErrorKind::InvalidInput => "EINVAL",
            _ => "windows_guard_spawn_failed",
        }
    }

    let mut args = env::args_os().skip(1).peekable();
    let mode = args
        .next()
        .unwrap_or_else(|| fail("missing launch status pipe"));
    if mode == "--bridge-stdio" {
        use std::fmt::Write as _;
        use std::path::PathBuf;

        let (executable, argv) = parse_payload(args).unwrap_or_else(|error| fail(error));
        let mut nonce = [0u8; 32];
        getrandom::fill(&mut nonce).unwrap_or_else(|error| fail(error));
        let mut session = String::with_capacity(nonce.len() * 2);
        for byte in nonce {
            write!(&mut session, "{byte:02x}").expect("writing to a String cannot fail");
        }
        let job = Job::create(&JobLimits::new().kill_on_close(true)).unwrap_or_else(|error| {
            fail(format_args!("cannot create the Bridge Job Object: {error}"))
        });
        let (stdin, stdout, stderr) = (io::stdin(), io::stdout(), io::stderr());
        let bridge = Launch::new(executable)
            .args(argv)
            .env("SEVENAGENT_BRIDGE_DRAIN_ID", &session)
            .create_no_window(true)
            .stdin(&stdin)
            .stdout(&stdout)
            .stderr(&stderr)
            .spawn_in_job(&job)
            .unwrap_or_else(|error| fail(format_args!("cannot start Bridge: {error}")));
        let bridge_pid = bridge.pid().ok();
        bridge.wait(None).unwrap_or_else(|error| fail(error));
        let code = bridge
            .exit_code()
            .unwrap_or_else(|error| fail(error))
            .unwrap_or(GUARD_FAILURE as u32);
        drop(bridge);
        // This process owns the session Job Object and its stdio stays open until
        // the tree has drained, including when a client has killed the inner guards.
        let _ = job.terminate(code);
        if matches!(
            job_drain::wait_until_empty(&job, Duration::from_secs(5)),
            Ok(true)
        ) {
            if let Some(state) = env::var_os("CODEX_OPENCODE_STATE_DIR")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
            {
                let receipts = state.join("provider-drain-receipts");
                let _ = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(receipts.join(format!("{session}.empty")));
                // Queue recovery also has to fence the exact Bridge PID. Its
                // proof remains available after the provider lease is removed.
                if let Some(pid) = bridge_pid {
                    let _ = OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(receipts.join(format!("queue-{pid}-{session}.empty")));
                }
            }
        }
        process::exit(code as i32);
    }
    if mode == "--process-table" {
        let include_count = match args.next() {
            None => false,
            Some(flag) if flag == "--with-count" && args.next().is_none() => true,
            _ => fail("the process table only accepts --with-count"),
        };
        process_snapshot::write_process_table(include_count)
            .unwrap_or_else(|error| fail(format_args!("cannot read process table: {error}")));
        return;
    }
    if mode == "--process-descendants" {
        descendants::run(args, io::stdout().lock()).unwrap_or_else(|error| {
            fail(format_args!("cannot capture process descendants: {error}"))
        });
        return;
    }
    if mode == "--check-containment" {
        containment::run(args, io::stdin().lock(), io::stdout().lock())
            .unwrap_or_else(|error| fail(format_args!("cannot check containment: {error}")));
        return;
    }
    if mode == "--terminate-verified" {
        if args.next().is_some() {
            fail("verified termination reads process identities from standard input");
        }
        verified_termination::run(io::stdin().lock(), io::stdout().lock())
            .unwrap_or_else(|error| fail(format_args!("verified termination: {error}")));
        return;
    }
    let status_pipe = mode;
    let valid_pipe = status_pipe
        .to_str()
        .and_then(|path| path.strip_prefix(r"\\.\pipe\sevenagent-guard-"))
        .is_some_and(|suffix| {
            suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        });
    if !valid_pipe {
        fail("invalid launch status pipe name");
    }
    // The owner supplies a separate credential before any job or payload can start.
    let mut token = [0; 32];
    io::stdin()
        .read_exact(&mut token)
        .unwrap_or_else(|error| fail(format_args!("cannot read owner token: {error}")));
    if !token.iter().all(u8::is_ascii_hexdigit) {
        fail("invalid owner token");
    }
    let pipe = OpenOptions::new()
        .write(true)
        .open(status_pipe)
        .unwrap_or_else(|error| fail(format_args!("cannot open launch status pipe: {error}")));
    let mut status = LaunchStatus { pipe, token };
    let deadline = args
        .next()
        .and_then(|value| value.to_str()?.parse::<u64>().ok())
        .filter(|value| *value <= MAX_DEADLINE_MS)
        .unwrap_or_else(|| fail_launch(&mut status, "EINVAL", "invalid launch deadline"));
    let (timeout_ms, watchdog_ms) = if args.peek().is_some_and(|flag| flag == "--timers") {
        args.next();
        let mut read_timer = || {
            args.next()
                .and_then(|value| value.to_str()?.parse::<u64>().ok())
                .filter(|value| *value <= MAX_TIMER_MS)
                .unwrap_or_else(|| fail_launch(&mut status, "EINVAL", "invalid supervisor timer"))
        };
        (read_timer(), read_timer())
    } else {
        (0, 0)
    };
    let confirmation_budget = if args.peek().is_some_and(|flag| flag == "--job-confirm-ms") {
        args.next();
        let milliseconds = args
            .next()
            .and_then(|value| value.to_str()?.parse::<u64>().ok())
            .filter(|value| (1..=MAX_TIMER_MS).contains(value))
            .unwrap_or_else(|| {
                fail_launch(
                    &mut status,
                    "EINVAL",
                    "invalid Job Object confirmation interval",
                )
            });
        Duration::from_millis(milliseconds)
    } else {
        Duration::from_secs(5)
    };
    let with_stdin = args.peek().is_some_and(|flag| flag == "--dispatch-stdin");
    let (executable, args, stdin_text) =
        if with_stdin || args.peek().is_some_and(|flag| flag == "--dispatch") {
            args.next();
            if args.next().is_some() {
                fail_launch(
                    &mut status,
                    "EINVAL",
                    "dispatch arguments must arrive on the owner pipe",
                );
            }
            status
                .report(format_args!("dispatching"))
                .unwrap_or_else(|error| {
                    fail(format_args!(
                        "cannot authenticate Windows dispatch: {error}"
                    ))
                });
            let request = dispatch::Dispatch::read(io::stdin().lock())
                .unwrap_or_else(|error| fail_launch(&mut status, "EINVAL", error));
            if request.stdin_text.is_some() != with_stdin {
                fail_launch(
                    &mut status,
                    "EINVAL",
                    "dispatch input does not match the launch mode",
                );
            }
            request
                .resolve()
                .unwrap_or_else(|error| fail_launch(&mut status, spawn_error_code(&error), error))
        } else {
            let (executable, args) = parse_payload(args)
                .unwrap_or_else(|error| fail_launch(&mut status, "EINVAL", error));
            (executable, args, None)
        };

    let job = Job::create(&JobLimits::new().kill_on_close(true)).unwrap_or_else(|error| {
        fail_launch(
            &mut status,
            "windows_guard_job_create_failed",
            format_args!("cannot create job: {error}"),
        )
    });
    // The owner pipe carries cancellation and bounded, fixed-size heartbeat frames.
    // The payload inherits neither the pipe nor the job handle.
    let (events, next_event) = mpsc::sync_channel(16);
    let owner_events = events.clone();
    thread::Builder::new()
        .name("bridge-owner-pipe".into())
        .spawn(move || {
            let mut input = io::stdin().lock();
            loop {
                let event = read_owner_event(&mut input);
                let heartbeat = matches!(event, Event::Heartbeat(_));
                if owner_events.send(event).is_err() || !heartbeat {
                    break;
                }
            }
        })
        .unwrap_or_else(|error| {
            fail_launch(
                &mut status,
                "windows_guard_owner_watch_failed",
                format_args!("cannot watch owner pipe: {error}"),
            )
        });

    let mut launch = Launch::new(executable);
    let payload_input = stdin_text.map(|text| {
        let (reader, writer) = io::pipe().unwrap_or_else(|error| {
            fail_launch(&mut status, "windows_guard_payload_input_failed", error)
        });
        (reader, writer, text)
    });
    if let Some((reader, _, _)) = &payload_input {
        launch.stdin(reader);
    }
    let stdout = io::stdout();
    let stderr = io::stderr();
    launch
        .args(args)
        .create_no_window(true)
        .stdout(&stdout)
        .stderr(&stderr);
    // Windows creates the payload inside the job before the payload can run.
    // The guard stays outside so it can observe and report the termination result.
    let wall = wall_ms()
        .unwrap_or_else(|error| fail_launch(&mut status, "windows_guard_clock_failed", error));
    if deadline != 0 && wall >= deadline {
        fail_launch(
            &mut status,
            "durable_launch_authority_expired",
            "launch authority expired",
        );
    }
    let timers = Timers::new(timeout_ms, watchdog_ms, deadline, Instant::now(), wall);
    let child = launch.spawn_in_job(&job).unwrap_or_else(|error| {
        fail_launch(
            &mut status,
            spawn_error_code(&error),
            format_args!("cannot spawn payload: {error}"),
        );
    });
    drop(launch);
    let input_receiver = payload_input.map(|(reader, mut writer, text)| {
        drop(reader);
        let input_events = events.clone();
        let (delivered, receiver) = mpsc::channel();
        thread::Builder::new()
            .name("bridge-payload-stdin".into())
            .spawn(move || {
                let success = writer.write_all(text.as_bytes()).is_ok();
                drop(writer);
                let _ = delivered.send(success);
                if !success {
                    let _ = input_events.send(Event::PayloadInputClosed);
                }
            })
            .unwrap_or_else(|error| fail(format_args!("cannot deliver payload input: {error}")));
        receiver
    });
    status
        .report(format_args!("started"))
        .unwrap_or_else(|error| fail(format_args!("cannot report payload launch: {error}")));
    thread::Builder::new()
        .name("bridge-payload-wait".into())
        .spawn(move || {
            let exit = child.wait(None).and_then(|_| {
                child
                    .exit_code()?
                    .ok_or_else(|| io::Error::other("payload still active after wait"))
            });
            // Release our process reference before the controller checks job accounting.
            drop(child);
            let _ = events.send(Event::PayloadExited(exit));
        })
        .unwrap_or_else(|error| fail(format_args!("cannot watch payload: {error}")));

    let mut event = wait_for_exit(next_event, timers)
        .unwrap_or_else(|error| fail(format_args!("cannot check supervisor timers: {error}")));
    if matches!(event, Event::PayloadExited(_)) {
        if let Some(receiver) = input_receiver {
            if receiver.recv_timeout(Duration::from_millis(250)) != Ok(true) {
                event = Event::PayloadInputClosed;
            }
        }
    }
    let mut timer_reason = None;
    let (exit_code, report) = match event {
        Event::Terminate | Event::TimerExpired(_) | Event::PayloadInputClosed => {
            let code = if let Event::TimerExpired(expiry) = event {
                timer_reason = Some(expiry.reason());
                expiry.exit_code()
            } else if matches!(event, Event::PayloadInputClosed) {
                timer_reason = Some("payload_input_closed");
                GUARD_FAILURE as u32
            } else {
                CANCELLED
            };
            match job.terminate(code) {
                Ok(()) => {
                    // Keep the original job handle open throughout the verification.
                    let report = match job_drain::wait_until_empty(&job, confirmation_budget) {
                        Ok(true) => "job_empty",
                        Ok(false) => "job_terminated",
                        Err(error) => {
                            eprintln!(
                                "bridge-windows-process-guard: cannot verify empty job: {error}"
                            );
                            "job_terminated"
                        }
                    };
                    (code as i32, Some(report))
                }
                Err(error) => {
                    eprintln!("bridge-windows-process-guard: cannot terminate job: {error}");
                    (GUARD_FAILURE, Some("job_termination_failed"))
                }
            }
        }
        Event::PayloadExited(Ok(code)) => (code as i32, Some("job_closed")),
        Event::PayloadExited(Err(error)) => fail(format_args!("cannot wait for payload: {error}")),
        Event::OwnerGone => (GUARD_FAILURE, None),
        Event::Heartbeat(_) => unreachable!("heartbeat is handled by the timer loop"),
    };
    // Kill-on-close handles owner loss, normal payload exit and failed termination calls.
    drop(job);
    if let Some(report) = report {
        let _ = match timer_reason {
            Some(reason) => status.report(format_args!("{report}:{reason}")),
            None => status.report(format_args!("{report}")),
        };
    }
    process::exit(exit_code);
}

#[cfg(not(windows))]
fn main() {
    eprintln!("bridge-windows-process-guard: Windows Job Objects are required");
    std::process::exit(125);
}
