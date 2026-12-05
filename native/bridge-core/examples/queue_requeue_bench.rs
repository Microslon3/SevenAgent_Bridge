//! Benchmark terminal requeue writes used by `migration/queue-requeue/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_requeue::{QueueRequeueRequest, handle};
use rusqlite::{Connection, params};
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(500);
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-requeue-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let db_path = root.join("state.sqlite");
    let db_path_string = db_path.to_string_lossy().into_owned();

    let setup = Connection::open(&db_path).expect("open setup db");
    setup
        .execute_batch(
            "CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
             revision INTEGER, idempotency_key TEXT, request_encrypted TEXT, record_json TEXT,
             updated_at TEXT, cancellation_requested_at TEXT);",
        )
        .expect("schema");
    let mut insert = setup
        .prepare("INSERT INTO opencode_jobs VALUES (?1, 'root', 'failed', 0, ?2, '', ?3, '', '')")
        .expect("prepare insert");
    for index in 0..iterations {
        let summary = r#"{"retryAttempt":1,"errorType":"agent_timeout"}"#;
        insert
            .execute(params![
                format!("mark-{index}"),
                format!("key-{index}"),
                summary
            ])
            .expect("insert mark");
        insert
            .execute(params![
                format!("patch-{index}"),
                format!("key-{index}"),
                summary
            ])
            .expect("insert patch");
    }
    drop(insert);
    drop(setup);

    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let marked = handle(QueueRequeueRequest::MarkRequeued {
            db_path: db_path_string.clone(),
            job_id: format!("mark-{index}"),
            new_job_id: format!("next-{index}"),
            now: "2026-01-01T00:00:00.000Z".into(),
            terminal_statuses: vec![],
        });
        assert_eq!(marked["marked"], true, "{marked}");
        checksum += 1;
        let patched = handle(QueueRequeueRequest::PatchTerminal {
            db_path: db_path_string.clone(),
            job_id: format!("patch-{index}"),
            fields: serde_json::json!({
                "retryDecisionOutcome": "gave_up",
                "retryDecisionAt": "2026-01-01T00:00:00.000Z"
            }),
            predicate: "retrySettle".into(),
            now: "2026-01-01T00:00:00.000Z".into(),
            terminal_statuses: vec![],
        });
        assert_eq!(patched["patched"], true, "{patched}");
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
