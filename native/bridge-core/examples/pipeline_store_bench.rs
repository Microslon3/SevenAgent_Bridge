//! Benchmark pipeline claim plus snapshot update used by
//! `migration/pipeline-store/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::pipeline_store::{ClaimCandidate, PipelineSnapshot, PipelineStoreRequest, handle};
use rusqlite::{Connection, params};
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(50);
    let at = "2026-01-01T00:00:00.000Z";
    let claimed_at = "2026-01-01T00:00:05.000Z";
    let lease = "2999-01-01T00:00:00.000Z";
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-pipeline-store-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let db_path = root.join("state.sqlite");
    let db_path_string = db_path.to_string_lossy().into_owned();
    let setup = Connection::open(&db_path).expect("open setup db");
    setup
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
             CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, lease_expires_at TEXT);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
               created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER, request_encrypted TEXT,
               details_encrypted TEXT, owner_instance_id TEXT, owner_generation TEXT, owner_heartbeat_at TEXT,
               owner_lease_expires_at TEXT, expected_child_count INTEGER, batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
             INSERT INTO bridge_instances VALUES ('bridge', '2999-01-01T00:00:00.000Z');",
        )
        .expect("schema");
    let mut insert = setup
        .prepare(
            "INSERT INTO opencode_pipelines VALUES (?1, 'root', 'planned', ?2, ?2, ?3, 2,
               'request', NULL, '', '', '', '', 0, 'unstarted', 'none', 'sqlite')",
        )
        .expect("prepare insert");
    for index in 0..iterations {
        insert
            .execute(params![
                format!("pipe-{index}"),
                at,
                format!(r#"{{"pipelineId":"pipe-{index}","status":"planned","revision":2}}"#)
            ])
            .expect("insert");
    }
    drop(insert);
    drop(setup);

    let started = Instant::now();
    let mut checksum = 0_u64;
    for index in 0..iterations {
        let pipeline_id = format!("pipe-{index}");
        let generation = format!("gen-{index}");
        let prepared = handle(PipelineStoreRequest::PrepareClaim {
            db_path: db_path_string.clone(),
            pipeline_id: pipeline_id.clone(),
        });
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let claimed = handle(PipelineStoreRequest::CommitClaim {
            db_path: db_path_string.clone(),
            pipeline_id: pipeline_id.clone(),
            mode: "claim".into(),
            expected_revision: 2,
            owner_instance_id: String::new(),
            owner_generation: String::new(),
            renewed_at: String::new(),
            renewed_lease_expires_at: String::new(),
            expected_pipeline_lease: String::new(),
            expected_instance_lease: None,
            candidate: Some(Box::new(ClaimCandidate {
                updated_at: claimed_at.into(),
                record_json: format!(
                    r#"{{"pipelineId":"{pipeline_id}","status":"planned","revision":3}}"#
                ),
                revision: 3,
                owner_instance_id: "bridge".into(),
                owner_generation: generation.clone(),
                owner_heartbeat_at: claimed_at.into(),
                owner_lease_expires_at: lease.into(),
                queue_mode: "sqlite".into(),
            })),
        });
        assert_eq!(claimed["outcome"], "claimed", "{claimed}");
        let updated = handle(PipelineStoreRequest::WriteSnapshot {
            db_path: db_path_string.clone(),
            create: false,
            expected_revision: Some(3),
            max_bytes: 2_000_000_000,
            snapshot: Box::new(PipelineSnapshot {
                pipeline_id: pipeline_id.clone(),
                cwd: "root".into(),
                status: "running".into(),
                created_at: at.into(),
                updated_at: claimed_at.into(),
                record_json: format!(
                    r#"{{"pipelineId":"{pipeline_id}","status":"running","revision":4}}"#
                ),
                revision: 4,
                request_encrypted: "request".into(),
                details_encrypted: String::new(),
                owner_instance_id: "bridge".into(),
                owner_generation: generation,
                owner_heartbeat_at: claimed_at.into(),
                owner_lease_expires_at: lease.into(),
                expected_child_count: 0,
                batch_state: "unstarted".into(),
                cleanup_state: "none".into(),
                queue_mode: "sqlite".into(),
            }),
        });
        assert_eq!(updated["outcome"], "updated", "{updated}");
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
