# Bridge benchmark

The offline benchmark opens the public MCP stdio interface and runs the same
synthetic workloads in two modes. A clean checkout needs Node.js 22.13 or later,
Git and npm dependencies. On Windows, `rustc` builds a small launcher for the
same JavaScript fixture used on Linux and macOS. The launcher is shared by
both Windows modes and is built before sampling.

- `node` runs the Bridge Node.js server directly with native helpers disabled.
- `rust` puts the Rust MCP proxy in front of the same Node.js server and enables
  the Rust core. On Windows it also enables the native process guard.

The fixture uses short-lived Git repositories, an isolated SQLite state directory
and synthetic OpenCode responses. It uses no remote model endpoint, account
profile or API key. The earlier `bin/mcp-health-benchmark.js` remains available
for operator-selected MCP installations.

## Run locally

```sh
npm ci --ignore-scripts --no-audit --no-fund
cargo +1.89.0 build --release --locked --manifest-path native/bridge-core/Cargo.toml
node bin/bridge-benchmark.js --mode both \
  --rust-core native/bridge-core/target/release/bridge-core \
  --cold 10 --warmup 3 --samples 20 --out bridge-latency.json
```

On Windows, use the `.exe` core and pass `--windows-guard
native/windows-process-guard/target/release/bridge-windows-process-guard.exe`.
Build it with the same Cargo command and the Windows guard manifest. Use an
absolute path for each binary or run from the repository root. Start a separate
resource run with `--resources` to sample the descendant count and working set
or RSS of the whole Bridge tree. Sampling adds work to the host, so compare
resource runs only with other resource runs.

Use `--scenarios toolsList,history,read,stream` to focus on specific workloads.
`--help` lists the scenarios and the JSON comparison command. The default
workload includes scoped reads, write worktrees and reviewed preview/apply,
parallel jobs, a queued pair, provider-slot contention, cancellation, a scope refusal, 5,000 history
records and 5,000 OpenCode event lines. Options `--seed`, `--history`,
`--events`, `--delay-ms` and `--queue-hold-ms` select deterministic inputs.

## Read the report

- Each `cold` sample starts a new process and reports time to the OS spawn event
  and the remaining initialize round trip separately. The round trip includes
  server startup after spawn. The host filesystem cache stays as-is. The first
  call of each scenario on the shared session is
  `first`. Warmups are saved as `warmup`. Only measured `warm` samples contribute
  to the warm p50/p95. The CLI uses nearest-rank percentiles. Use at least
  20 measured samples before interpreting p95. CI uses a short sample set to
  check behavior.
- `phaseMs` comes from Bridge's reported phase timings. Worker sleep, its
  synchronization wait, output streaming, queue wait and integration preview
  and apply have separate fields. With parallel jobs, worker time is summed
  across workers. An outside-agent estimate from Bridge timings excludes the
  agent interval. It includes the preparation and completion phases.
- Each write sample uses a distinct tracked fixture file and the exact receipt
  returned by preview. Fixture commits occur after the measured apply. The
  temporary write worktrees remain in the fixture until its disposal so deferred
  cleanup cannot acquire the integration lock during the next sample.
- The report stores numeric samples and digests of public tool shapes and
  expected outputs. It stores payload starts, MCP call counts, fixture bytes read
  or emitted, and sampled peak tree working set or RSS where requested. MCP
  polling counts can vary with scheduling. RSS is an observed sum and may count
  shared pages more than once. Periodic sampling can miss short-lived processes.
  The harness does not infer a total SQL statement count or Bridge event-loop
  delay from these measurements.
- Cancellation and refusal are distinct outcomes. Errors stay in the report
  with their elapsed times. If any expectation fails or two modes disagree on
  output digests or decisions, the command writes the report and exits nonzero.
  It never writes request text, file contents, absolute fixture paths, secrets
  or MCP response bodies to the report. Set `BRIDGE_BENCH_DEBUG=1` only for local
  fixture diagnostics. Debug stderr can contain temporary paths.

## Compare a change

Run the benchmark from the baseline and candidate checkouts on the same host
with the same Node.js and Git versions, fixture settings, mode, native build
profile and resource sampling choice. Use the same version of the benchmark
harness in both checkouts. Build each Rust binary from its corresponding
checkout. The report records both binary hashes, the Git commit, whether the
checkout was dirty, and the OS. Use matching runner/host classes for repeated
comparisons.

```sh
node bin/bridge-benchmark.js compare baseline.json candidate.json --out delta.json
```

### SQLite queue reads and writer contention

Use the history scenario above for MCP round-trip latency. To isolate the SQLite
queue query and compare it with another checkout, run the companion fixture
from the candidate checkout. Install dependencies in both checkouts using
`npm ci --ignore-scripts` and use the same Node.js binary for each pair.

```sh
node bin/benchmarks/queue-read.js --source /path/to/baseline --out queue-baseline.json
node bin/benchmarks/queue-read.js --source /path/to/candidate --out queue-candidate.json
```

Each run seeds 5,000 completed jobs and reads the latest 100. It discards ten
warm-up queries, measures 80 normal reads, then measures five reads with a
separate writer holding an uncommitted transaction for up to 450 ms. The two
reports should have matching `resultSha256` values before comparing timings.
`opens` counts handles created by the production state opener. `readsWithCommits`
counts reads after which an independent observer sees a change in SQLite's
`data_version`. The timer reports event-loop delay in the process running the
queue query. The entire fixture uses local SQLite and requires no provider.

The regression test also checks that warmed queries leave the instance lease
untouched, see subsequent commits and reject invalid state paths. To roll back
an affected caller independently, restore `openLockDb` for that caller and keep
the remaining read and write paths in place.

### SQLite recovery candidate selection

Run the same recovery fixture against clean baseline and candidate checkouts
with dependencies installed and the same Node.js binary.

```sh
node --expose-gc bin/benchmarks/queue-recovery.js --source /path/to/baseline --out recovery-baseline.json
node --expose-gc bin/benchmarks/queue-recovery.js --source /path/to/candidate --out recovery-candidate.json
```

Each run keeps 50,000 terminal jobs in SQLite. It tests 1, 300 and 1,000 active
jobs with one expired job, 300 fresh locally tracked jobs, and recovery of 300
expired jobs in one transaction. The Node path runs the same planner as native
recovery and commits the planned changes. The fixture has no pipelines and
disables retry dispatch to keep asynchronous scheduler work out of the
measurements. Compare matching `resultSha256`
values for the recovered IDs and resulting rows before comparing performance.
An instrumented pass counts executed SQL statements and the bytes of private
fields materialized into Node. It samples JavaScript heap at statement
boundaries and reports growth over the post-GC starting heap. Separate passes
measure p50 and p95 recovery latency and the delay of a pending 1 ms timer.
Fixture setup, result hashing and restoring rows stay outside those timings.
The fixture uses synthetic payloads and local SQLite.

To roll back this optimization, restore the original planner in
`lib/queue/leases.js` and rerun the comparison and recovery tests. The Node and
Rust apply transactions and native receipts belong to the recovery path.

### Git object reads in integration simulation

```sh
node bin/benchmarks/integration-objects.js --mode legacy --out integration-objects-legacy.json
node bin/benchmarks/integration-objects.js --mode batch --out integration-objects-batch.json
```

The fixture runs the production legacy and batch readers sequentially over
identical patches of 1, 10, 100 and 1,000 files. Each reader has one first run
and three warm runs by default. The first run uses a new simulation directory
and may see a warm OS disk cache. Compare matching snapshot hashes from the two
reports. The benchmark measures total simulation and object-phase p50/p95,
Git process counts, blob bytes, sampled Node RSS and event-loop delay. The
commands above start each RSS series in a fresh Node process. `--sizes` and
`--samples` can narrow a run.

Bridge uses `cat-file --batch-check` to validate per-file and aggregate
sizes before a second `cat-file --batch` process reads approved blobs.
`CODEX_OPENCODE_INTEGRATION_OBJECT_READER=legacy` selects the per-file reader
at Bridge startup for rollback or comparison. The batch reader waits at most
15 seconds for each object response and bounds each phase by the existing
heavy Git timeout. A batch evidence failure rejects the simulation.

### Interpreting comparisons

The comparison validates identical fixture settings, cases, outcomes and output
digests before reporting per-mode p50/p95. Compare short CI runs for
correctness and operation counts. Use repeated larger local runs for time or
memory conclusions. CI records artifacts and enforces exact fixture payload
start counts and outcomes. It has no shared millisecond threshold across OSes.

If a candidate changes a digest, permits a refused operation or fails
cancellation, investigate that discrepancy before comparing speed. For a
confirmed regression, revert the candidate commit on a branch (for a merge,
use `git revert -m 1 MERGE_SHA` with the mainline parent). Rerun the same
baseline scenarios and publish the comparison with the revert.
