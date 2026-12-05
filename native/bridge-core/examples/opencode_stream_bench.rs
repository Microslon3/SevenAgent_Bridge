//! Benchmark the OpenCode event-stream state machine.
#![forbid(unsafe_code)]

use bridge_core::opencode_stream::{StreamRequest, inspect};
use serde::Deserialize;
use std::fs;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    stdout: String,
    max_assistant_response_chars: usize,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args
        .next()
        .unwrap_or_else(|| "migration/opencode-stream/bench-fixture.json".into());
    let iterations: u64 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(100);
    let fixture: Fixture =
        serde_json::from_str(&fs::read_to_string(&fixture_path).expect("fixture"))
            .expect("fixture json");
    let started = Instant::now();
    let mut checksum = 0_u64;
    for _ in 0..iterations {
        let facts = inspect(StreamRequest {
            stdout: fixture.stdout.clone(),
            max_assistant_response_chars: fixture.max_assistant_response_chars,
        });
        checksum += facts["finalText"].as_str().map_or(0, str::len) as u64
            + facts["toolOutcomes"].as_array().map_or(0, Vec::len) as u64
            + facts["parsedEvents"].as_u64().unwrap_or(0);
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
