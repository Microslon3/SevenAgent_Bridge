//! Benchmark atomic pipeline activation used by
//! `migration/queue-pipeline/bench.js`.
#![forbid(unsafe_code)]

use bridge_core::queue_requeue::{PipelineCandidate, PipelineChild, QueueRequeueRequest, handle};
use rusqlite::{Connection, params};
use std::fs;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let iterations: u64 = std::env::args()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(50);
    let child_count = 4_u64;
    let at = "2026-01-01T00:00:05.000Z";
    let lease = "2999-01-01T00:00:00.000Z";
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root: PathBuf = std::env::temp_dir()
        .canonicalize()
        .expect("canonical temp dir")
        .join(format!("bridge-pipeline-bench-{suffix}"));
    fs::create_dir_all(&root).expect("temp dir");
    let db_path = root.join("state.sqlite");
    let db_path_string = db_path.to_string_lossy().into_owned();
    let setup = Connection::open(&db_path).expect("open setup db");
    setup
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
             CREATE TABLE opencode_jobs (job_id TEXT PRIMARY KEY, cwd TEXT, status TEXT, agent TEXT,
               mode TEXT, created_at TEXT, started_at TEXT, finished_at TEXT, record_json TEXT,
               owner_instance_id TEXT, owner_process_id INTEGER, owner_generation TEXT, updated_at TEXT,
               heartbeat_at TEXT, lease_expires_at TEXT, cancellation_requested_at TEXT,
               child_process_id INTEGER, child_process_started_at TEXT, revision INTEGER,
               idempotency_key TEXT UNIQUE, request_encrypted TEXT, result_encrypted TEXT);
             CREATE TABLE bridge_instances (instance_id TEXT PRIMARY KEY, process_id INTEGER, started_at TEXT, heartbeat_at TEXT, lease_expires_at TEXT);
             CREATE TABLE opencode_pipelines (pipeline_id TEXT PRIMARY KEY, cwd TEXT, status TEXT,
               created_at TEXT, updated_at TEXT, record_json TEXT, revision INTEGER, request_encrypted TEXT,
               details_encrypted TEXT, owner_instance_id TEXT, owner_generation TEXT, owner_heartbeat_at TEXT,
               owner_lease_expires_at TEXT, expected_child_count INTEGER, batch_state TEXT, cleanup_state TEXT, queue_mode TEXT);
             CREATE TABLE opencode_pipeline_children (pipeline_id TEXT, ordinal INTEGER, job_id TEXT,
               created_at TEXT, PRIMARY KEY (pipeline_id, ordinal), UNIQUE (job_id));",
        )
        .expect("schema");
    setup
        .execute(
            "INSERT INTO bridge_instances VALUES ('bridge', 42, ?1, ?1, ?2)",
            params![at, lease],
        )
        .expect("bridge");
    let mut insert_plan = setup
        .prepare(
            "INSERT INTO opencode_pipelines VALUES (?1, 'root', 'planned', ?2, ?2, ?3, 3, 'request', NULL,
               'bridge', 'gen', ?2, ?4, 0, 'unstarted', 'none', 'sqlite')",
        )
        .expect("prepare plan");
    for plan in 0..iterations {
        insert_plan
            .execute(params![
                format!("plan-{plan}"),
                at,
                r#"{"status":"planned","revision":3}"#,
                lease
            ])
            .expect("plan");
    }
    drop(insert_plan);
    drop(setup);

    let started = Instant::now();
    let mut checksum = 0_u64;
    for plan in 0..iterations {
        let pipeline_id = format!("plan-{plan}");
        let children = (0..child_count)
            .map(|index| PipelineChild {
                job_id: format!("{pipeline_id}-c{index}"),
                cwd: "root".into(),
                agent: "builder".into(),
                mode: "write".into(),
                created_at: at.into(),
                owner_instance_id: "bridge".into(),
                owner_process_id: 42,
                owner_generation: "gen".into(),
                idempotency_key: Some(format!("{pipeline_id}-k{index}")),
                request_encrypted: "cipher".into(),
                result_encrypted: "result".into(),
                held_record_json: format!(
                    r#"{{"jobId":"{pipeline_id}-c{index}","status":"held","revision":0}}"#
                ),
                pending_record_json: format!(
                    r#"{{"jobId":"{pipeline_id}-c{index}","status":"pending","revision":1}}"#
                ),
            })
            .collect::<Vec<_>>();
        let outcome = handle(QueueRequeueRequest::ActivatePipelineBatch {
            db_path: db_path_string.clone(),
            bridge_instance_id: "bridge".into(),
            pipeline_id,
            expected_revision: 3,
            owner_generation: "gen".into(),
            max_bytes: 2_000_000_000,
            incoming_bytes: 100,
            commit_at: at.into(),
            commit_lease_expires_at: lease.into(),
            candidate: Box::new(PipelineCandidate {
                record_json: r#"{"status":"running","revision":4}"#.into(),
                details_encrypted: "details".into(),
                revision: 4,
                expected_child_count: i64::try_from(child_count).unwrap_or(i64::MAX),
                cleanup_state: "none".into(),
            }),
            children,
        });
        assert_eq!(outcome["ok"], true, "{outcome}");
        checksum += 1;
    }
    let wall_ms = started.elapsed().as_secs_f64() * 1000.0;
    let _ = fs::remove_dir_all(root);
    println!(
        "{{\"language\":\"rust\",\"iterations\":{iterations},\"operations\":{iterations},\"children\":{child_count},\"wallMs\":{:.3},\"checksum\":{checksum}}}",
        (wall_ms * 1000.0).round() / 1000.0
    );
}
