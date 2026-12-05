//! Benchmark the provider route policy used by `migration/provider-route/bench.js`.
//!
//! Usage: `provider_route_bench [fixture.json] [iterations]`.
#![forbid(unsafe_code)]

use bridge_core::provider_route::{
    Gateway, Metadata, attest_provider_route, bind_provider_route_policy, parse_provider_routes,
    verify_provider_route_worker_config,
};
use serde_json::Value;
use std::fs;
use std::time::Instant;

fn main() {
    let mut args = std::env::args().skip(1);
    let fixture_path = args
        .next()
        .unwrap_or_else(|| "migration/provider-route/bench-policy.json".into());
    let iterations: u64 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(20_000);
    let fixture: Value = serde_json::from_str(&fs::read_to_string(&fixture_path).expect("fixture"))
        .expect("fixture json");
    let raw = Value::String(serde_json::to_string(&fixture["routes"]).expect("routes"));
    let metadata: Metadata = serde_json::from_value(fixture["metadata"].clone()).expect("metadata");
    let config = fixture["config"].clone();
    let worker = fixture["worker"].clone();
    let gateway: Gateway = serde_json::from_value(fixture["gateway"].clone()).expect("gateway");

    let started = Instant::now();
    let mut checksum = 0_u64;
    for _ in 0..iterations {
        let routes = parse_provider_routes(&raw).expect("parse");
        let fingerprint = bind_provider_route_policy(&routes).expect("fingerprint");
        let attested = attest_provider_route(&routes, &metadata, None, &config).expect("attest");
        let endpoint = attested["endpoint"].as_str().expect("endpoint").len();
        let verified = verify_provider_route_worker_config(&worker, &routes[0], &gateway);
        checksum +=
            routes.len() as u64 + fingerprint.len() as u64 + endpoint as u64 + u64::from(verified);
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
