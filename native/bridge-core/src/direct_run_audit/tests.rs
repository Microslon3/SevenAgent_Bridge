use super::*;
use rusqlite::Connection;
use std::time::{SystemTime, UNIX_EPOCH};

fn fixture() -> (String, Connection) {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("bridge-direct-runs-{suffix}.sqlite"));
    let path_string = path.to_string_lossy().into_owned();
    let db = Connection::open(&path_string).unwrap();
    db.execute_batch(
        "CREATE TABLE opencode_direct_runs (
           run_id TEXT PRIMARY KEY, project_key TEXT NOT NULL, status TEXT NOT NULL,
           error_type TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, finished_at TEXT,
           duration_ms INTEGER, agent TEXT NOT NULL, configured_model TEXT NOT NULL DEFAULT '',
           model_evidence_present INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'direct',
           job_id TEXT NOT NULL DEFAULT '', runner_profile TEXT NOT NULL DEFAULT '',
           codex_profile TEXT NOT NULL DEFAULT '', agent_run_ms INTEGER, startup_ms INTEGER,
           provider_wait_ms INTEGER, usage_steps INTEGER, tokens_input INTEGER, tokens_output INTEGER,
           tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
           cost REAL, provider_retry_warnings INTEGER, owner_instance_id TEXT NOT NULL DEFAULT '',
           owner_process_id INTEGER, result_sealed TEXT, result_chars INTEGER
         );",
    )
    .unwrap();
    (path_string, db)
}

fn start_record(run_id: &str, started_at: &str) -> DirectRunStart {
    DirectRunStart {
        run_id: run_id.into(),
        project_key: "project".into(),
        kind: "direct".into(),
        job_id: String::new(),
        started_at: started_at.into(),
        agent: "builder".into(),
        runner_profile: String::new(),
        codex_profile: String::new(),
        owner_instance_id: "bridge".into(),
        owner_process_id: Some(42),
    }
}

fn finish_record(run_id: &str, status: &str) -> DirectRunFinish {
    DirectRunFinish {
        run_id: run_id.into(),
        status: status.into(),
        error_type: String::new(),
        finished_at: "2026-01-01T00:05:00.000Z".into(),
        duration_ms: 300_000,
        configured_model: "opencode/model".into(),
        model_evidence_present: true,
        metrics: DirectRunMetrics {
            agent_run_ms: Some(1000),
            output_count: Some(2),
            cost: Some(0.25),
            ..DirectRunMetrics::default()
        },
        result_sealed: Some("sealed".into()),
        result_chars: Some(42),
    }
}

#[test]
fn start_finish_and_prune_transactions_cover_the_audit_contract() {
    let (path, db) = fixture();
    let started = start(
        &path,
        &start_record("run-1", "2026-01-01T00:00:00.000Z"),
        10,
        "2025-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        &[],
    )
    .unwrap();
    assert_eq!(started["ok"], true);
    let finished = finish(&path, &finish_record("run-1", "completed")).unwrap();
    assert_eq!(finished["ok"], true);
    let row = db
        .query_row(
            "SELECT status, result_sealed, result_chars, model_evidence_present, cost FROM opencode_direct_runs WHERE run_id='run-1'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, i64>(3)?, row.get::<_, f64>(4)?)),
        )
        .unwrap();
    assert_eq!(row, ("completed".into(), "sealed".into(), 42, 1, 0.25));
    let missing = finish(&path, &finish_record("missing", "completed")).unwrap();
    assert_eq!(missing["errorType"], "direct_run_audit_missing");
}

#[test]
fn orphan_abandonment_retention_and_row_cap_are_atomic() {
    let (path, db) = fixture();
    db.execute_batch(
        "INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at)
         VALUES ('orphan', 'project', 'started', '2026-01-01T00:00:00.000Z', 'builder', NULL);
         INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at)
         VALUES ('old', 'project', 'completed', '2020-01-01T00:00:00.000Z', 'builder', '2020-01-01T00:00:00.000Z');",
    )
    .unwrap();
    let pruned = prune(
        &path,
        1,
        "2025-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        &["orphan".to_owned()],
    )
    .unwrap();
    assert_eq!(pruned["abandoned"], 1);
    assert_eq!(pruned["expired"], 1);
    let status: String = db
        .query_row(
            "SELECT status FROM opencode_direct_runs WHERE run_id='orphan'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "abandoned");
    db.execute(
        "INSERT INTO opencode_direct_runs (run_id, project_key, status, started_at, agent, finished_at)
         VALUES ('live', 'project', 'started', '2026-01-01T00:00:00.000Z', 'builder', NULL)",
        [],
    )
    .unwrap();
    let full = start(
        &path,
        &start_record("new", "2026-01-01T00:00:00.000Z"),
        1,
        "2025-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        &[],
    )
    .unwrap();
    assert_eq!(full["errorType"], "direct_run_audit_full");
    drop(db);
    let _ = std::fs::remove_file(path);
}
