//! Update the parent and siblings of a recovered queue job within its transaction.

use rusqlite::{Connection, OptionalExtension, params};

pub(crate) fn propagate(db: &Connection, job: &str, at: &str) -> rusqlite::Result<()> {
    let pipeline: Option<String> = db
        .query_row(
            "SELECT relation.pipeline_id
         FROM opencode_pipeline_children AS relation
         WHERE relation.job_id = ?",
            [job],
            |row| row.get(0),
        )
        .optional()?;
    let Some(pipeline) = pipeline.filter(|id| !id.is_empty()) else {
        return Ok(());
    };
    let parent: Option<String> = db
        .query_row(
            "SELECT status FROM opencode_pipelines WHERE pipeline_id = ?",
            [&pipeline],
            |row| row.get(0),
        )
        .optional()?;
    if !matches!(parent.as_deref(), Some("planned" | "running")) {
        return Ok(());
    }
    let (failed, cancelled): (i64, i64) = db.query_row(
        "SELECT
           SUM(CASE WHEN job.status IN ('failed', 'interrupted', 'not_resumable') THEN 1 ELSE 0 END) AS failed_count,
           SUM(CASE WHEN job.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_count
         FROM opencode_pipeline_children AS relation
         JOIN opencode_jobs AS job ON job.job_id = relation.job_id
         WHERE relation.pipeline_id = ?",
        [&pipeline],
        |row| Ok((row.get::<_, Option<i64>>(0)?.unwrap_or(0), row.get::<_, Option<i64>>(1)?.unwrap_or(0))),
    )?;
    let status = if failed > 0 {
        "failed"
    } else if cancelled > 0 {
        "cancelled"
    } else {
        return Ok(());
    };
    db.execute(
        "UPDATE opencode_jobs
           SET status = 'cancelled', finished_at = ?, cancellation_requested_at = ?, updated_at = ?,
               heartbeat_at = '', lease_expires_at = '', child_process_id = 0, child_process_started_at = '',
               record_json = json_set(
                 CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                 '$.status', 'cancelled', '$.finishedAt', ?, '$.cancellationRequested', 1,
                 '$.cancellationRequestedAt', ?, '$.errorType', 'agent_cancelled'
               ),
               revision = revision + 1
           WHERE job_id IN (
             SELECT sibling.job_id FROM opencode_pipeline_children AS sibling
             WHERE sibling.pipeline_id = ? AND sibling.job_id <> ?
           )
             AND status IN ('held', 'pending', 'planned', 'blocked')",
        params![at, at, at, at, at, pipeline, job],
    )?;
    db.execute(
        "UPDATE opencode_jobs
           SET cancellation_requested_at = CASE
                 WHEN cancellation_requested_at IS NULL OR cancellation_requested_at = '' THEN ?
                 ELSE cancellation_requested_at
               END,
               updated_at = ?,
               record_json = json_set(
                 CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                 '$.cancellationRequested', 1, '$.cancellationRequestedAt', ?
               ),
               revision = revision + 1
           WHERE job_id IN (
             SELECT sibling.job_id FROM opencode_pipeline_children AS sibling
             WHERE sibling.pipeline_id = ? AND sibling.job_id <> ?
           )
             AND status IN ('running', 'validating', 'reviewing', 'testing')",
        params![at, at, at, pipeline, job],
    )?;
    db.execute(
        "UPDATE opencode_pipelines
           SET status = ?, updated_at = ?,
               record_json = json_set(
                 CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END,
                 '$.status', ?, '$.finishedAt', ?
               ),
               revision = revision + 1
           WHERE pipeline_id = ? AND status IN ('planned', 'running')",
        params![status, at, status, at, pipeline],
    )?;
    Ok(())
}
