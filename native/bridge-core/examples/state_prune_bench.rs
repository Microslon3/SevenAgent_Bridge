//! Benchmark the retention/pruning transaction used by
//! `migration/state-prune/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::state_prune::{StatePruneRequest, prune};
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(50);
    let schema_path = std::env::args()
        .nth(2)
        .unwrap_or_else(|| "migration/state-prune/bench-schema.sql".into());
    let schema = fs::read_to_string(schema_path).expect("schema");
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-prune-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let mut db_paths = Vec::new();
    for index in 0..iterations {
        let db_path = root.join(format!("state-{index}.sqlite"));
        let db_path_string = db_path.to_string_lossy().into_owned();
        let db = Connection::open(&db_path_string).expect("open");
        db.execute_batch(&schema).expect("schema");
        drop(db);
        db_paths.push(db_path_string);
    }
    let started = Instant::now();
    let mut checksum = 0_u64;
    for db_path_string in db_paths {
        let outcome = prune(StatePruneRequest {
            db_path: db_path_string,
            now_ms: 10_000,
            queue_cutoff: "2020-01-01T00:00:00.000Z".into(),
            audit_cutoff: 5_000,
            audit_cutoff_iso: "2020-01-01T00:00:00.000Z".into(),
            terminal_pipeline_max_rows: 100,
            terminal_job_max_rows: 100,
            terminal_integration_max_rows: 100,
        });
        assert_eq!(outcome["ok"], true, "{outcome}");
        checksum += 1;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    let _ = fs::remove_dir_all(root);
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"operations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
