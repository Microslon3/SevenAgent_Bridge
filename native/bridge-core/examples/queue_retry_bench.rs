//! Benchmark the queue retry policy used by `migration/queue-retry/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_retry::apply_policy;
use serde::Deserialize;
use serde_json::Value;
use std::fs;
use std::time::Instant;

#[derive(Deserialize)]
struct Fixture {
    allowlist: Vec<String>,
    jobs: Vec<Value>,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args
        .next()
        .unwrap_or_else(|| "migration/queue-retry/bench-fixture.json".into());
    let iterations: u64 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(500);
    let fixture: Fixture =
        serde_json::from_str(&fs::read_to_string(&fixture_path).expect("fixture"))
            .expect("fixture json");
    let started = Instant::now();
    let mut checksum = 0_u64;
    for _ in 0..iterations {
        for job in &fixture.jobs {
            let write = job.get("write").and_then(Value::as_bool).unwrap_or(false);
            let (_, adjusted) =
                apply_policy(job, "", "sqlite", write, &fixture.allowlist, "reader")
                    .expect("policy");
            checksum += adjusted["scopeContract"]["modelRequirement"]["model"]
                .as_str()
                .map_or(0, str::len) as u64;
        }
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
