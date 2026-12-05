//! Benchmark the Scope Contract policy work used by `migration/scope-contract/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::scope_contract::{apply_policy, format_contract, normalize_policy};
use serde::Deserialize;
use serde_json::Value;
use std::fs;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    raw_policy: Value,
    jobs: Vec<Value>,
    contract: Value,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args
        .next()
        .unwrap_or_else(|| "migration/scope-contract/bench-fixture.json".into());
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
        let policy = normalize_policy(&fixture.raw_policy).expect("policy");
        let jobs = apply_policy(&fixture.jobs, &policy, true).expect("jobs");
        checksum += jobs.len() as u64
            + jobs[0]["allowedEdits"].as_array().map_or(0, Vec::len) as u64
            + format_contract(&fixture.contract, &serde_json::json!({})).len() as u64;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
