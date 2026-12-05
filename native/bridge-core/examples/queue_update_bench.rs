//! Benchmark the existing queue-record update used by
//! `migration/queue-update/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_requeue::{QueueRequeueRequest, UpdateQueueRecord, handle};
use rusqlite::Connection;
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
        .join(format!("bridge-update-bench-{suffix}"));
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
             INSERT INTO bridge_instances VALUES ('bridge', '2999-01-01T00:00:00.000Z');
             INSERT INTO opencode_jobs VALUES ('job', 'root', 'running', 'builder', 'write',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '',
               '{\"revision\":2,\"status\":\"running\"}', 'bridge', 42, 'gen',
               '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z',
               '2999-01-01T00:00:00.000Z', '', 0, '', 2, 'key', 'cipher', NULL);",
        )
        .expect("schema");
    drop(setup);

    let started = Instant::now();
    let mut checksum = 0_u64;
    let mut revision = 2_i64;
    for _ in 0..iterations {
        let prepared = handle(QueueRequeueRequest::PrepareUpdate {
            db_path: db_path_string.clone(),
            job_id: "job".into(),
            attempted_revision: revision,
            owner_generation: "gen".into(),
            bridge_instance_id: "bridge".into(),
        });
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let next = revision + 1;
        let committed = handle(QueueRequeueRequest::CommitUpdate {
            db_path: db_path_string.clone(),
            job_id: "job".into(),
            expected_status: "running".into(),
            expected_revision: revision,
            owner_generation: "gen".into(),
            bridge_instance_id: "bridge".into(),
            update_at: "2026-01-01T00:00:04.000Z".into(),
            record: Box::new(UpdateQueueRecord {
                cwd: "root".into(),
                status: "running".into(),
                agent: "builder".into(),
                mode: "write".into(),
                started_at: "2026-01-01T00:00:01.000Z".into(),
                finished_at: String::new(),
                record_json: format!(r#"{{"revision":{next},"status":"running"}}"#),
                owner_instance_id: "bridge".into(),
                owner_process_id: 42,
                owner_generation: "gen".into(),
                heartbeat_at: "2026-01-01T00:00:03.000Z".into(),
                lease_expires_at: "2999-01-01T00:00:00.000Z".into(),
                cancellation_requested_at: String::new(),
                child_process_id: 0,
                child_process_started_at: String::new(),
                result_encrypted: Some("result".into()),
            }),
        });
        assert_eq!(committed["outcome"], "updated", "{committed}");
        revision = next;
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
