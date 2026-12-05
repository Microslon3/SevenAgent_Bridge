//! Benchmark worktree artifact reserve + state updates.
#![forbid(unsafe_code)]

use bridge_core::worktree_registry::{WorktreeRegistryRequest, handle};
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(100);
    let schema_path = std::env::args()
        .nth(2)
        .unwrap_or_else(|| "migration/worktree-registry/bench-schema.sql".into());
    let schema = fs::read_to_string(schema_path).expect("schema");
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-worktree-registry-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let db_path = root.join("state.sqlite");
    let db_path_string = db_path.to_string_lossy().into_owned();
    let db = Connection::open(&db_path_string).expect("open");
    db.execute_batch(&schema).expect("schema");
    drop(db);
    let now = "2026-01-01T00:00:00.000Z";
    let statuses = vec![
        "creating".to_owned(),
        "retained".to_owned(),
        "cleanup_failed".to_owned(),
        "in_use".to_owned(),
        "cleanup_pending".to_owned(),
    ];
    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let worktree_path = format!("/repo/w/{index}");
        let reserved = handle(WorktreeRegistryRequest::Reserve {
            db_path: db_path_string.clone(),
            cwd: "/repo".into(),
            worktree_path: worktree_path.clone(),
            branch: format!("branch-{index}"),
            job_id: format!("job-{index}"),
            now: now.into(),
            max_count: 10_000,
            max_bytes: 1_000_000_000,
            retained_statuses: statuses.clone(),
        });
        assert_eq!(reserved["ok"], true, "{reserved}");
        let marked = handle(WorktreeRegistryRequest::MarkState {
            db_path: db_path_string.clone(),
            worktree_path,
            cwd: "/repo".into(),
            status: "retained".into(),
            measured_bytes: Some(42),
            now: now.into(),
        });
        assert_eq!(marked["ok"], true, "{marked}");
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
