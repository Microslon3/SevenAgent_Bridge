//! Benchmark state schema creation used by `migration/state-schema/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::state_schema::{StateSchemaRequest, apply};
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(20);
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-schema-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let db_path = root.join(format!("state-{index}.sqlite"));
        fs::File::create(&db_path).expect("create fixture database");
        let outcome = apply(StateSchemaRequest {
            db_path: db_path.to_string_lossy().into_owned(),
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
