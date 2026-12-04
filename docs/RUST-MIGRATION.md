# Rust migration for the Windows process supervisor

## 1. Legacy baseline

The Bridge starts a Node.js process supervisor for managed commands. The Windows
path uses PowerShell process snapshots and `taskkill` to establish and clean up
the process tree. The supervisor already treats Windows tree termination as best
effort and records uncertainty when it cannot verify cleanup. The existing
isolated `bin/process-supervisor.js --self-test` passed before the migration.
The legacy source is `bin/process-supervisor.js` (1,256 physical lines). The
phase report opts this baseline file into the migration tool's census, which
omits JavaScript by default. The Rust census covers the new guard, while the
legacy census includes the entire supervisor, so the counts describe different scopes.

## 2. Target architecture

| Existing responsibility | First-stage owner |
| --- | --- |
| Launch authority, MCP control messages, timers and evidence | `bin/process-supervisor.js` |
| Windows executable and argument validation at the native boundary | `native/windows-process-guard/src/lib.rs` |
| Process creation inside a Windows job, cancellation and cleanup on owner loss | `native/windows-process-guard/src/main.rs` |

The guard creates the payload directly inside a Windows Job Object with
kill-on-close. The guard stays outside that job and keeps its non-inherited
handle. When the Node supervisor disappears and closes the owner pipe, the
guard drops the handle and Windows tears down the payload's process tree.
The Rust crate forbids local `unsafe` code. The `win-custody` dependency
provides the safe interface to Win32.

## 3. Call-site contract

With the guard enabled on Windows, the Node supervisor starts the Rust guard
in the requested directory with the requested environment. It passes the
status pipe, launch deadline and timers as guard options. A bounded message
on the owner pipe carries the original command and arguments. The payload
receives null stdin, and stdout, stderr and exit status reach the supervisor.
A token sent over the owner pipe authenticates launch and job status. The
guard rechecks the supplied deadline immediately before spawning. The
reported supervisor payload PID identifies the guard on this route.

Build the guard and set `CODEX_OPENCODE_WINDOWS_PROCESS_GUARD` to the absolute
`.exe` path in the Bridge server's environment.

```powershell
cargo build --locked --release --manifest-path native/windows-process-guard/Cargo.toml
$env:CODEX_OPENCODE_WINDOWS_PROCESS_GUARD = (Resolve-Path native/windows-process-guard/target/release/bridge-windows-process-guard.exe).Path
```

Restart the Bridge server to apply the setting. The route applies to supervised
Windows commands on Windows 10, Windows Server 2016 and later releases.
For an OpenCode installation with a native binary,
set `CODEX_OPENCODE_EXECUTABLE` to that binary's absolute path or a command name
resolvable from the configured environment.
Clear the setting and restart to switch back.

For project-scoped Codex setup, set the guard variable before running
`node bin/setup.js --project-dir <absolute-project-directory> --client codex --yes`
with the appropriate `--opencode-executable` path. Setup writes the guard path
into this project's `opencode` MCP entry.

## 4. Verification and parity

Cargo tests exercise argument validation and literal argument preservation.
The Windows Node integration suite runs synthetic executables through the guard
and the existing supervisor. It compares normal output and exit status and
checks timeout, owner loss and descendant cleanup after normal exit. Timing and PIDs are excluded
from exact comparison. There are no numerical kernels or floating-point results.

```powershell
cargo test --locked --all-targets --manifest-path native/windows-process-guard/Cargo.toml
$env:BRIDGE_TEST_WINDOWS_PROCESS_GUARD = (Resolve-Path native/windows-process-guard/target/release/bridge-windows-process-guard.exe).Path
node --test tests/windows-process-guard.test.js
```

## 5. Benchmark plan

Use the same local executable, payload and output contract for the measured
legacy and guard launches. Report sample counts, median wall-clock time and peak
working set with an explicit process boundary. A comparison of 12
synthetic launches per route gave medians of 104 ms for Node and 131 ms with the
Rust guard. All 12 pairs matched in arguments, stderr and exit code. The sum of
the peak working sets of the supervisor, guard (when enabled), and direct
payload was 85.2 MiB and 89.7 MiB in one held-open sample per route.

The first stage prioritizes cleanup correctness. Data-layout optimization is
inapplicable to this I/O-bound path. Profile-guided optimization requires a
representative workload and remains outside the initial opt-in milestone.

## 6. Roadmap

1. Verify the opt-in guard and the fallback route on Windows.
2. Verify nested-job compatibility with the actual supported MCP clients before
   promoting the native route.
3. Use cancellation and launch measurements to decide which remaining
   supervisor functions merit a Rust port.

## 7. Process table in Rust

The guard also exposes `--process-table` for `lib/process-table.js`. It reads
`Win32_Process` locally via WMI and returns PID, parent PID and UTC FILETIME as
the existing CSV format. Six-digit CIM fractions are converted to ten FILETIME
ticks per microsecond. An absent creation time is preserved as unknown, so a
still-live PID without a verified timestamp keeps its containment record.

The native reader checks the final row count before trusting the snapshot.
If the native process table fails, is incomplete or omits the calling process's
PID, the Bridge uses the PowerShell probe within the original command timeout
budget. The Windows supervisor uses the same reader for
descendant diagnosis after its payload exits and records the snapshot source.

When a guard is configured, descendant cleanup sends the selected PID and
FILETIME pairs to `--terminate-verified` on standard input. The guard validates
the batch before acting. For each target it reads `GetProcessTimes` and, on a
match at the snapshot's microsecond precision, calls `TerminateProcess` on the
same Windows handle. A recycled PID with a different timestamp is skipped. The
supervisor requires one result per PID and reports an incomplete reply as
unconfirmed. PowerShell termination is used by installations without a guard.

On Windows, `node bin/process-supervisor.js --self-test` exercises the unguarded
after-exit fallback with a surviving descendant. The Windows guard and process
table tests exercise native snapshots, address-based termination, and real Job
Object cleanup.

A local comparison matched PID, parent PID and FILETIME for 523 identities
that remained stable across both providers. In five process-table samples per
route, the median was 742 ms through PowerShell and 492 ms through the native
guard. These measurements cover the snapshot command only.

```powershell
node --test tests/windows-process-table.test.js
```

Cancel acceptance uses Codex App Server's MCP tool call with an ephemeral thread,
isolated Bridge state, and a synthetic local executable that spawns two
descendants. The check verifies the identity of the Rust guard and observes the
four processes before cancellation and their exit afterward. No model call is
needed for this verification.

## 8. Cancelling a running Windows job

The supervisor sends a cancellation byte on the owner pipe. The Rust guard
calls `TerminateJobObject` on its own job handle and reports the result on the
authenticated status pipe. The supervisor records `windows_job_object` and
requires both an empty job and closed stdio to confirm termination. If the guard hangs,
terminating the owned guard closes its last job handle. Windows launches that
run without a guard use the existing `taskkill` route.

## 9. Execution timeout and heartbeat watchdog

For guarded Windows launches, Rust starts both timers immediately before
creating the payload. The execution timeout uses a monotonic clock and cannot
be extended. Node forwards each authorized heartbeat with its absolute lease
deadline over the owner pipe. Rust caps the watchdog window at the earlier of
that deadline and the configured interval. An expired watchdog cannot be
revived by a queued heartbeat. Launches without the guard retain the Node timers.

When a timer expires, Rust calls `TerminateJobObject` and reports the cause on
the authenticated status pipe. The job receives exit code `124` for an
execution timeout or `70` for an expired watchdog. The Bridge applies its
conservative containment policy when the job's drain cannot be confirmed.

## 10. Confirming that a Windows job is empty

After `TerminateJobObject` succeeds for cancellation, execution timeout or
watchdog expiry, the guard keeps the original job handle open and queries
`QueryInformationJobObject(JobObjectBasicAccountingInformation)`. It polls
`ActiveProcesses` within the supervisor's confirmation budget and reports
`job_empty` with the timer reason, when applicable, only when Windows reports
zero. The Node supervisor requires that authenticated report and closed stdio
before setting `treeTerminationConfirmed`. A failed query or an exhausted
budget leaves the result unconfirmed and kill-on-close handles cleanup when
the guard exits.

The guard crate still forbids `unsafe` code. A small local dependency wraps
the single Win32 query and exposes a safe API over a borrowed job handle.

## 11. Dispatching Windows commands

The guard resolves bare command names from the launch directory and `PATH`,
respecting `NoDefaultCurrentDirectoryInExePath` for bare-name lookup. It searches
qualified relative paths directly and keeps explicitly pinned absolute `.exe`
paths exact. When appending an executable extension, it tries `.com` and then
`.exe`. Direct `.cmd` and `.bat` launches remain invalid on the shell-free route.
Rust launches the resolved executable under the same Job Object, and Node
continues to relay the existing MCP lifecycle events. Windows installations
without the guard retain the Node launcher.

## 12. Capturing Windows containment evidence

With the guard enabled, `processDescendants` asks Rust for the relevant
tree. The guard reads and validates one Windows snapshot, then traverses
the parent links breadth-first and returns the selected PIDs and their
creation timestamps. The Bridge keeps the same stored evidence fields
and continues to treat missing creation times as PID-only evidence.

The native probe and the compatibility path share the process-table time
budget. Both paths record at most 4,096 descendants and mark the evidence
incomplete if another descendant is found. The existing reclaim policy
keeps incomplete evidence quarantined.

## 13. Reclaiming Windows quarantines

With the guard enabled, Bridge sends the saved containment record to the
read-only Rust probe on standard input. Rust validates the same record fields
and observes the configured grace period before checking each Windows PID.
It uses the same process handle to wait for exit and read the creation time,
so PID reuse between the two checks cannot change the identity being checked.
Known FILETIME values are compared at the precision of the saved snapshot.

The probe reports `gone` only when every recorded process has exited, is
absent, or its PID now belongs to a different process. PID-only records
require proof of absence or exit. A live PID with an unreadable or unknown
creation time, an invalid record, or an incomplete native reply keeps the
quarantine. Bridge still applies the existing SQLite release transactions.
Windows installations without the guard and other platforms keep the
JavaScript verification path.

## 14. OpenCode token usage and tool weights

The optional Bridge core computes token totals and tool weights across
OpenCode sessions. The MCP server sends normalized step counts, redacted
tool labels and result lengths over standard input. It applies the reply
to the existing usage and heaviest-tool fields. Response integrity, model
evidence and provider error handling continue to use the current event
inspection code.

Build the helper with `cargo build --locked --release --manifest-path
native/bridge-core/Cargo.toml`. Set `CODEX_OPENCODE_RUST_CORE` to the
absolute path to the resulting `bridge-core` binary or `bridge-core.exe`.
Project setup copies an explicitly supplied path into the managed MCP
entry. Without a configured helper, or if the helper cannot return valid
metrics within two seconds, Bridge computes the same fields in JavaScript.

```powershell
cargo test --locked --manifest-path native/bridge-core/Cargo.toml
node --test tests/opencode-rust-metrics.test.js
npm run test:events
```

## 15. Git patch review and worktree statistics

The Bridge core reads the patch through standard input and returns file
metadata, the formatted diff stat, and paths whose binary hunks require
reviewer acknowledgement. Integration preview and worktree summaries use
that result when the configured core returns a valid response. Bridge
can also compute those fields through the JavaScript compatibility path.

The Rust parser decodes Git C-quoted paths, counts lines inside hunks,
and uses JavaScript UTF-16 widths for alignment. The binary gate accepts
CRLF input. The file metadata parser uses LF headers, matching the existing
display contract. The preview receipt covers the original patch bytes.

Build the core using the command in section 14 before running the native
parity and transport checks.

~~~powershell
node --test tests/git-patch-rust.test.js tests/opencode-rust-metrics.test.js
~~~

## 16. Admission of validation commands

With the Bridge core configured, validation preparation sends the command
and operator allowlist to Rust. The core returns the exact argument vector
or the existing parse or policy refusal. The policy covers interpreter
options, package-manager subcommands and bounded Git read/check vectors.
Bridge resolves the admitted executable, verifies its identity and hash,
and supplies the approved vector to the normal validation runner.

The compatibility implementation serves synchronous self-check planning
and handles unavailable or invalid native replies. Build the core using
section 14 to compare the Rust and JavaScript decisions.

~~~powershell
node --test tests/validation-rust-admission.test.js
~~~

## 17. Reusing the Bridge core process

A configured Bridge core starts on the first request. The MCP server
shares the process across OpenCode metrics, Git patch review and validation
admission. It sends one operation and byte-counted payload over stdin and
reads one bounded JSON reply from stdout.

While the process handles a request, a concurrent request uses the
original one-shot command. The one-shot command also supports binaries
without the resident protocol. Both routes use the same Rust operations
and a single two-second budget per call. The resident exits when its
owner closes stdin. The Bridge also retires a resident after 30 seconds
of inactivity, on cancellation, or after a framing failure.

~~~powershell
node --test tests/native-core-resident.test.js
~~~

## 18. Rust MCP stdio entry point

A client can launch the Bridge core with the following arguments:

~~~text
bridge-core --mcp-stdio-v1 <absolute-node-executable> <absolute-server.js>
~~~

Use the server environment and integrity pins for the selected checkout.
The Rust process owns the public stdin/stdout connection. The Bridge tool
backend handles initialization and tool dispatch. After a successful
initialization for a known protocol version, Rust answers a parameterless
ping. Other messages are passed to the backend without re-encoding.
The entry point accepts request frames up to 10 MiB and response frames
up to 32 MiB, including the newline delimiter.

Closing the public input closes the backend stream. The backend exits
when the frontend closes its input pipe, and the frontend enforces a
two-second shutdown deadline. Client traffic and server notifications
use the JSON-RPC newline framing described in the
[MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

~~~powershell
node --test tests/rust-mcp-stdio.test.js
~~~

## 19. MCP tool catalogue in Rust

Bridge passes the tool list selected by the SDK to the Rust core along
with the catalogue's editorial rules. Rust compacts the input schemas,
descriptions and execution metadata for that page. The SDK handles
pagination and checks tool calls against its registered schemas.

The native MCP entry uses its own executable as the core when
CODEX_OPENCODE_RUST_CORE is absent. A configured path overrides
that selection. Bridge probes catalogue support once before using the
resident connection for that operation. Cores without support continue
to serve their other operations while Bridge formats the catalogue in
JavaScript.

~~~powershell
$core = (Resolve-Path native/bridge-core/target/release/bridge-core.exe).Path
node bin/verify-isolated.js --node tests/review-tools-list-budget.js --rust-mcp $core
~~~

## 20. SQLite lock snapshot experiment

In commit cb4210a, the lock registry delegated the sweep and
snapshot used by list_agent_locks to --lock-snapshot-v1. The Node runtime
resolves the project database and applies its schema migrations first.
The core opens that database with rusqlite and uses one SQLite transaction
to remove expired rows, retire runs that lost their last lock, remove
their queue associations and return the surviving locks in display order.
A quarantined lock keeps its no-expiry marker and its queue association.
The response omits lock tokens.

Bridge uses its existing SQLite path when the configured core cannot
supply a valid snapshot. Callers with an existing Node transaction also
use the local SQLite connection. The lock acquisition and renewal
operations still run in Node.

~~~powershell
cargo build --locked --release --manifest-path native/bridge-core/Cargo.toml
node --test tests/lock-snapshot-rust.test.js tests/native-core-resident.test.js
node bin/verify-isolated.js --node tests/property-locks.js
~~~

## 21. SQLite lock mutation experiment

Commit d344a2c added the experimental acquire, renew and release operations through
--lock-mutation-v1. The Node runtime validates paths, bootstraps the
SQLite schema, generates lock IDs and tokens, and owns heartbeat timers.
Rust receives token and task digests for persistence. The acquire
transaction checks the integration journal, path conflicts and queue
ownership before committing the run, its locks and its queue association.
Release checks the token and keeps the association until the last path
has been released. Renewal checks the complete owned scope and preserves
quarantines. An incomplete native renewal rolls back.

The JavaScript compatibility path remains available to an older core
and to registries with paths that require legacy normalization. When a
native acquire reply is lost, Bridge checks for the committed lock using
the generated token digest. If it cannot confirm the lock, it fences its
run ID against a late insert.

~~~powershell
cargo build --locked --release --manifest-path native/bridge-core/Cargo.toml
node --test tests/lock-mutation-rust.test.js tests/lock-snapshot-rust.test.js tests/native-core-resident.test.js
node bin/verify-isolated.js --node tests/property-locks.js
~~~

## 22. Node.js lock operations

The MCP server uses Node.js for SQLite lock acquisition, renewal, release
and listing. Expiry cleanup and listing share one transaction. Renewal
checks the durable deadline after obtaining the SQLite write lock and
rolls back a partial scope. The native lock experiment and its bundled
SQLite dependency were removed from the core. Commits cb4210a and d344a2c retain the experimental code
and tests. The Windows process guard owns native supervision and Job
Object cleanup.

The broader Rust migration is paused. Existing native operations remain
tracked by their Windows and Rust/Node compatibility checks.

## 23. SQLite queue claim and watchdog lease in Rust

When a compatible core is configured, `--queue-ownership-v1` claims
scheduled jobs and renews the lease used by the process watchdog. The queue
transaction opens an existing project database and uses bundled SQLite for
queue operations. Lock acquisition, renewal, release and listing use the
Node.js registry described above. The claim keeps the parent-pipeline, revision, owner,
lease, and cancellation predicates together with the SQLite update. The watchdog checks both
the job and instance leases.

The caller supplies a short-lived SQLite authorization. Rust stores the
acknowledgement in the same commit as the queue update. The caller
consumes that acknowledgement or revokes the outstanding authorization
before the compatibility path can write. The scheduled batch is
described in section 24.

~~~powershell
node --test tests/queue-ownership-rust.test.js
node bin/verify-isolated.js --node tests/property-queue-leases.js
~~~

## 24. SQLite lease heartbeat batches in Rust

The timer sends one `--queue-heartbeat-v1` request per database when a
compatible core is configured. Rust renews the instance, its queue jobs
and its pipeline leases in one transaction. Reacquisition of a lapsed
pre-execution job still requires its owner generation and revision.
Memory-mode work renews only the process lease.

The host coalesces overlapping ticks, consumes the durable batch receipt,
and reads current SQLite metadata before updating the in-memory records
and delivering cancellations. Stale-record recovery still runs after the
heartbeat transaction.

~~~powershell
node --test tests/queue-heartbeat-rust.test.js tests/queue-ownership-rust.test.js
node bin/verify-isolated.js --node tests/review-batch-race.js
~~~

## 25. SQLite queue recovery in Rust

The queue timer, startup recovery and confirmed queue recovery tool use
`--queue-recovery-v1` when a compatible core is configured. The host
prepares candidate summaries using the existing clock, PID and
redaction rules. Rust checks the observed owner, revision, lease and
legacy sealing state before writing a terminal outcome. The same
transaction updates the parent pipeline and its siblings, removes
ordinary locks for the recovered job's generation and records its
acknowledgement. Quarantined paths keep their lock associations.

The host consumes that acknowledgement before logging the result or
scheduling a retry. If the operation is unavailable, the host revokes
its authorization and recomputes from SQLite in the compatibility
transaction. Read-only inspection runs without a recovery request.

~~~powershell
cargo build --locked --release --manifest-path native/bridge-core/Cargo.toml
node --test tests/queue-recovery-rust.test.js
node bin/verify-isolated.js --node tests/review-flex-resume.js
~~~
