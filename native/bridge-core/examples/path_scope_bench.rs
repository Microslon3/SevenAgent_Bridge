//! Benchmark the path/Scope Contract group assessment used by
//! `migration/path-scope/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::path_scope::{PathPlan, assess_paths};
use serde::Deserialize;
use std::fs;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    cwd: String,
    case_mode: String,
    changed: Vec<String>,
    plans: Vec<PathPlan>,
    literal_patterns: Vec<String>,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args
        .next()
        .unwrap_or_else(|| "migration/path-scope/bench-fixture.json".into());
    let iterations: u64 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(2_000);
    let fixture: Fixture =
        serde_json::from_str(&fs::read_to_string(&fixture_path).expect("fixture"))
            .expect("fixture json");
    let started = Instant::now();
    let mut checksum = 0_u64;
    for _ in 0..iterations {
        let outcome = assess_paths(
            &fixture.changed,
            &fixture.plans,
            &fixture.cwd,
            &fixture.case_mode,
            &fixture.literal_patterns,
        );
        checksum += outcome["disallowedFiles"]
            .as_array()
            .map_or(0, |items| items.len()) as u64;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
