use super::*;
use rusqlite::Connection;
use std::time::{SystemTime, UNIX_EPOCH};

fn fixture() -> (String, Connection) {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("bridge-worktree-registry-{suffix}.sqlite"));
    let path_string = path.to_string_lossy().into_owned();
    let db = Connection::open(&path_string).unwrap();
    db.execute_batch(
        "CREATE TABLE worktree_artifacts (worktree_path TEXT PRIMARY KEY, cwd TEXT NOT NULL,
               branch TEXT NOT NULL, job_id TEXT NOT NULL, status TEXT NOT NULL,
               measured_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL, cleaned_at TEXT);",
    )
    .unwrap();
    (path_string, db)
}

#[test]
fn claim_retained_handles_live_stale_dry_run_and_serial_lock() {
    let (path, db) = fixture();
    let now = "2026-01-01T00:00:00.000Z";
    db.execute_batch(&format!(
            "INSERT INTO worktree_artifacts VALUES ('/w/retained', '/repo', 'b', 'old', 'retained', 0, '{now}', '{now}', NULL);
             INSERT INTO worktree_artifacts VALUES ('/w/live', '/repo', 'b', 'live', 'in_use', 0, '{now}', '{now}', NULL);
             INSERT INTO worktree_artifacts VALUES ('/w/stale', '/repo', 'b', 'dead', 'in_use', 0, '{now}', '{now}', NULL);"
        ))
        .unwrap();
    let claimed = claim_retained(
        &path,
        "/repo",
        "/w/retained",
        "new",
        false,
        now,
        10,
        &[],
        "old",
        "retained",
        true,
    )
    .unwrap();
    assert_eq!(claimed["ok"], true);
    assert_eq!(claimed["continuedFrom"], "old");
    assert_eq!(status(&path, "/w/retained", "/repo").unwrap(), "in_use");
    let dry = claim_retained(
        &path,
        "/repo",
        "/w/retained",
        "dry",
        true,
        now,
        10,
        &[],
        "new",
        "in_use",
        true,
    )
    .unwrap();
    assert_eq!(dry["ok"], true);
    assert_eq!(status(&path, "/w/retained", "/repo").unwrap(), "in_use");
    let live = claim_retained(
        &path,
        "/repo",
        "/w/live",
        "new",
        false,
        now,
        10,
        &["live".to_owned()],
        "live",
        "in_use",
        true,
    )
    .unwrap();
    assert_eq!(live["errorType"], "worktree_in_use");
    let stale = claim_retained(
        &path,
        "/repo",
        "/w/stale",
        "new",
        false,
        now,
        10,
        &[],
        "dead",
        "in_use",
        true,
    )
    .unwrap();
    assert_eq!(stale["ok"], true);
    assert_eq!(status(&path, "/w/stale", "/repo").unwrap(), "in_use");
    let raced = claim_retained(
        &path,
        "/repo",
        "/w/retained",
        "late",
        false,
        now,
        10,
        &[],
        "old",
        "retained",
        true,
    )
    .unwrap();
    assert_eq!(raced["errorType"], "worktree_in_use");
    let missing = claim_retained(
        &path,
        "/repo",
        "/w/none",
        "new",
        false,
        now,
        10,
        &[],
        "",
        "",
        true,
    )
    .unwrap();
    assert_eq!(missing["errorType"], "worktree_not_retained");
    db.execute_batch("CREATE TABLE locks (cwd TEXT, lock_mode TEXT, expires_at INTEGER)")
        .unwrap();
    db.execute(
        "INSERT INTO locks VALUES ('/repo', 'serial_integration', 100)",
        [],
    )
    .unwrap();
    let held = claim_retained(
        &path,
        "/repo",
        "/w/retained",
        "new",
        false,
        now,
        10,
        &[],
        "new",
        "in_use",
        true,
    )
    .unwrap();
    assert_eq!(held["errorType"], "worktree_in_use");
    drop(db);
    let _ = std::fs::remove_file(path);
}

#[test]
fn reconcile_reserve_mark_and_delete_transactions() {
    let (path, db) = fixture();
    let now = "2026-01-01T00:00:00.000Z";
    let discovered = vec![DiscoveredWorktree {
        path: "/w/discovered".into(),
        branch: "discovered".into(),
        job_id: "discovered".into(),
        status: "retained".into(),
        measured_bytes: 12,
    }];
    let present = HashMap::from([("/w/discovered".to_owned(), true)]);
    let reconciled = reconcile(&path, "/repo", now, &discovered, &present).unwrap();
    assert_eq!(reconciled["discovered"], 1);
    assert_eq!(status(&path, "/w/discovered", "/repo").unwrap(), "retained");
    let reserved = reserve(
        &path,
        "/repo",
        "/w/reserved",
        "branch",
        "job",
        now,
        10,
        1000,
        &["retained".to_owned(), "creating".to_owned()],
    )
    .unwrap();
    assert_eq!(reserved["ok"], true);
    mark_state(&path, "/w/reserved", "/repo", "retained", Some(42), now).unwrap();
    assert_eq!(status(&path, "/w/reserved", "/repo").unwrap(), "retained");
    delete_creating(&path, "/w/reserved", "/repo").unwrap();
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM worktree_artifacts WHERE worktree_path='/w/reserved'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    let rows = list(&path, &["retained".to_owned()], "").unwrap();
    assert_eq!(rows.len(), 2);
    db.execute_batch(
            "INSERT INTO worktree_artifacts VALUES ('/w/dead', '/repo', 'dead', 'dead-job', 'in_use', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL);
             INSERT INTO worktree_artifacts VALUES ('/w/alive', '/repo', 'alive', 'alive-job', 'in_use', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL);",
        )
        .unwrap();
    let recovered = recover_claims(&path, now, &["alive-job".to_owned()]).unwrap();
    assert_eq!(recovered, vec!["/w/dead".to_owned()]);
    assert_eq!(status(&path, "/w/dead", "/repo").unwrap(), "retained");
    assert_eq!(status(&path, "/w/alive", "/repo").unwrap(), "in_use");
    release_claim(&path, "/w/alive", "/repo", "alive-job", now).unwrap();
    assert_eq!(status(&path, "/w/alive", "/repo").unwrap(), "retained");
    let capacity = reserve(
        &path,
        "/repo",
        "/w/capacity",
        "branch",
        "job",
        now,
        1,
        1000,
        &["retained".to_owned(), "creating".to_owned()],
    )
    .unwrap();
    assert_eq!(capacity["errorType"], "worktree_capacity_exceeded");
    drop(db);
    let _ = std::fs::remove_file(path);
}
