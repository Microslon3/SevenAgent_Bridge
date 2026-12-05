//! Benchmark the queue admission transaction used by
//! `migration/queue-admission/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_requeue::{AdmittedQueueRecord, QueueRequeueRequest, handle};
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(200);
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-admission-bench-{suffix}"));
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
               idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);",
        )
        .expect("schema");
    drop(setup);

    let record_json = r#"{"jobId":"bench","requestFingerprint":"fp","status":"pending"}"#;
    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let outcome = handle(QueueRequeueRequest::Admit {
            db_path: db_path_string.clone(),
            record: Box::new(AdmittedQueueRecord {
                job_id: format!("job-{index}"),
                cwd: "root".into(),
                status: "pending".into(),
                agent: "builder".into(),
                mode: "write".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                started_at: String::new(),
                finished_at: String::new(),
                record_json: record_json.into(),
                owner_instance_id: "bridge".into(),
                owner_process_id: 42,
                owner_generation: "gen".into(),
                heartbeat_at: "2026-01-01T00:00:00.000Z".into(),
                lease_expires_at: "2026-01-01T00:01:00.000Z".into(),
                cancellation_requested_at: String::new(),
                child_process_id: 0,
                child_process_started_at: String::new(),
                revision: 0,
                idempotency_key: Some(format!("key-{index}")),
                request_encrypted: Some("cipher".into()),
                result_encrypted: None,
            }),
            request_fingerprint: "fp".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
            max_bytes: 2_000_000_000,
        });
        assert_eq!(outcome["outcome"], "inserted", "{outcome}");
        checksum += 1;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    let _ = fs::remove_dir_all(root);
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"operations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
