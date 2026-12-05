//! Microbenchmark for pure worktree cleanup decisions.
#![forbid(unsafe_code)]

use bridge_core::worktree_policy::{
    branch_cleanup_decision, cleanup_decision, empty_retry_decision, sweep_decision,
};
use std::time::Instant;

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(1_000_000);
    let oid = "a".repeat(40);
    let started = Instant::now();
    let mut checksum = 0_u64;
    for _ in 0..iterations {
        let plan = cleanup_decision("on_success", true, true, "branch", &oid, &oid);
        checksum += plan["action"].as_str().map_or(0, str::len) as u64;
        let branch = branch_cleanup_decision("branch", &oid, true);
        checksum += branch["action"].as_str().map_or(0, str::len) as u64;
        let empty = empty_retry_decision("write", "/tmp/worktree", 0, true, &oid, 0, "", 0, &oid);
        checksum += u64::from(empty["remove"].as_bool().unwrap_or(false));
        let sweep = sweep_decision("/tmp/worktree", false, false, "", false, true, "present");
        checksum += sweep["action"].as_str().map_or(0, str::len) as u64;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
