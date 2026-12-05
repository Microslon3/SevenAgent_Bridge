//! Benchmark one terminal queue commit used by
//! `migration/queue-terminal/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_requeue::{QueueRequeueRequest, TerminalQueueRecord, handle};
use rusqlite::{Connection, params};
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(100);
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-terminal-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let db_path = root.join("state.sqlite");
    let db_path_string = db_path.to_string_lossy().into_owned();
    let setup = Connection::open(&db_path).expect("open setup db");
    setup
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
             CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
               mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
               owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
               heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
               child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
               idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);
             CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
             CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT, created_at TEXT);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, status TEXT, record_json TEXT, revision INTEGER, updated_at TEXT);
             INSERT INTO bridge_instances VALUES ('bridge', '2999-01-01T00:00:00.000Z');",
        )
        .expect("schema");
    let mut insert = setup
        .prepare(
            "INSERT INTO opencode_jobs VALUES (?1, 'root', 'running', 'builder', 'read',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '',
               '{\"revision\":2,\"status\":\"running\"}', 'bridge', 42, 'gen',
               '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z',
               '2999-01-01T00:00:00.000Z', '', 0, '', 2, ?2, 'cipher', NULL)",
        )
        .expect("prepare insert");
    for index in 0..iterations {
        insert
            .execute(params![format!("job-{index}"), format!("key-{index}")])
            .expect("insert");
    }
    drop(insert);
    drop(setup);

    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let job_id = format!("job-{index}");
        let prepared = handle(QueueRequeueRequest::PrepareTerminal {
            db_path: db_path_string.clone(),
            job_id: job_id.clone(),
            attempted_revision: 2,
            owner_generation: "gen".into(),
            bridge_instance_id: "bridge".into(),
        });
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let payload = TerminalQueueRecord {
            status: "failed".into(),
            started_at: "2026-01-01T00:00:01.000Z".into(),
            finished_at: "2026-01-01T00:00:05.000Z".into(),
            record_json: r#"{"revision":3,"status":"failed"}"#.into(),
            heartbeat_at: "2026-01-01T00:00:02.000Z".into(),
            lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
            child_process_id: 0,
            child_process_started_at: String::new(),
        };
        let cancelled = TerminalQueueRecord {
            status: "cancelled".into(),
            record_json: r#"{"revision":3,"status":"cancelled"}"#.into(),
            ..payload.clone()
        };
        let committed = handle(QueueRequeueRequest::CommitTerminal {
            db_path: db_path_string.clone(),
            job_id,
            attempted_revision: 2,
            observed_revision: Some(2),
            attempted_owner_generation: "gen".into(),
            bridge_instance_id: "bridge".into(),
            defer_cancellation_envelope: true,
            has_cancellation_envelope: false,
            update_at: "2026-01-01T00:00:05.000Z".into(),
            pre_exec: Box::new(payload.clone()),
            active: Box::new(payload),
            cancelled: Box::new(cancelled),
            result_encrypted: Some("result".into()),
            cancellation_result_encrypted: None,
        });
        assert_eq!(committed["outcome"], "updated", "{committed}");
        checksum += 1;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    let _ = fs::remove_dir_all(root);
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"operations\":{},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        iterations * 2,
        (wall_ms * 1000.0).round() / 1000.0
    );
}
