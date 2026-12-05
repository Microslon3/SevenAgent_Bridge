//! Queue retry policy validation, model fallback and backoff arithmetic.
//!
//! The SQLite requeue transaction and the live pause registry stay in Node. This
//! module owns the deterministic policy shape, the model order and the wait
//! calculations that decide whether a failed job may be retried.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;

const DEFAULT_ATTEMPTS: u64 = 4;
const MAX_ATTEMPTS: u64 = 10;
const MAX_MODELS: usize = 8;
const MAX_BLOCKED_BACKOFF_MS: i64 = 60_000;
const BLOCKED_BACKOFF_SHIFT_CAP: u32 = 16;
const INFRA_RETRY_BASE_MS: i64 = 45_000;
const REQUESUE_KEY_MAX: usize = 200;

/// A parsed `provider/model[@variant]` retry entry.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryModel {
    pub provider: String,
    pub model: String,
    pub variant: String,
    pub spec: String,
}

/// A normalized retry policy stored in the encrypted request.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPolicy {
    pub models: Vec<RetryModel>,
    pub max_attempts: u64,
}

/// A native queue retry request from the Node frontend.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum QueueRetryRequest {
    ValidatePolicy {
        job: Value,
        #[serde(default)]
        allowlist: Vec<String>,
        #[serde(default)]
        sanitized_reader_agent: String,
    },
    ApplyPolicy {
        job: Value,
        #[serde(default)]
        parent_job_id: String,
        #[serde(default)]
        queue_mode: String,
        #[serde(default)]
        has_write_intent: bool,
        #[serde(default)]
        allowlist: Vec<String>,
        #[serde(default)]
        sanitized_reader_agent: String,
    },
    AutoIntegrationDelay {
        round: i64,
        #[serde(default)]
        self_test: bool,
    },
    InfraRetryAt {
        infra_retries: i64,
        now_ms: i64,
    },
    BlockedBackoff {
        count: i64,
        poll_ms: i64,
    },
    RequeueKey {
        original: Value,
        sequence: i64,
    },
    ModelLabel {
        summary: Value,
    },
    DecisionPending {
        record: Value,
        has_request: bool,
    },
    ChooseModel {
        #[serde(default)]
        candidates: Vec<RetryCandidate>,
        #[serde(default)]
        pauses: HashMap<String, i64>,
        now_ms: i64,
    },
    PausedUntil {
        #[serde(default)]
        pause_keys: Vec<String>,
        #[serde(default)]
        pauses: HashMap<String, i64>,
    },
    NextScheduleDelay {
        #[serde(default)]
        records: Vec<Value>,
        has_capacity: bool,
        progressed: bool,
        now_ms: i64,
        poll_ms: i64,
    },
}

/// A rotated retry candidate with the pause keys the caller resolved for it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryCandidate {
    pub spec: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub pause_keys: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryError {
    pub error_type: &'static str,
    pub error: String,
}

impl RetryError {
    fn invalid(error: impl Into<String>) -> Self {
        Self {
            error_type: "retry_policy_invalid",
            error: error.into(),
        }
    }

    fn not_allowlisted(error: impl Into<String>) -> Self {
        Self {
            error_type: "retry_policy_model_not_allowlisted",
            error: error.into(),
        }
    }

    fn not_applicable(error_type: &'static str, error: impl Into<String>) -> Self {
        Self {
            error_type,
            error: error.into(),
        }
    }
}

/// Apply one queue retry request.
///
/// ```
/// use bridge_core::queue_retry::{QueueRetryRequest, handle};
/// let request: QueueRetryRequest = serde_json::from_value(serde_json::json!({
///     "operation": "validatePolicy",
///     "job": {"models": ["demo/review@low"], "maxAttempts": 3},
///     "allowlist": ["demo/review@low"]
/// })).unwrap();
/// let outcome = handle(request);
/// assert_eq!(outcome["ok"], true);
/// assert_eq!(outcome["policy"]["maxAttempts"], 3);
/// ```
pub fn handle(request: QueueRetryRequest) -> Value {
    match request {
        QueueRetryRequest::ValidatePolicy {
            job,
            allowlist,
            sanitized_reader_agent,
        } => match validate_policy(&job, &allowlist, &sanitized_reader_agent) {
            Ok(policy) => json!({ "ok": true, "policy": policy }),
            Err(error) => {
                json!({ "ok": false, "errorType": error.error_type, "error": error.error })
            }
        },
        QueueRetryRequest::ApplyPolicy {
            job,
            parent_job_id,
            queue_mode,
            has_write_intent,
            allowlist,
            sanitized_reader_agent,
        } => match apply_policy(
            &job,
            &parent_job_id,
            &queue_mode,
            has_write_intent,
            &allowlist,
            &sanitized_reader_agent,
        ) {
            Ok((policy, job)) => json!({ "ok": true, "policy": policy, "job": job }),
            Err(error) => {
                json!({ "ok": false, "errorType": error.error_type, "error": error.error })
            }
        },
        QueueRetryRequest::AutoIntegrationDelay { round, self_test } => {
            json!({ "ok": true, "delayMs": auto_integration_delay(round, self_test) })
        }
        QueueRetryRequest::InfraRetryAt {
            infra_retries,
            now_ms,
        } => json!({ "ok": true, "atMs": infra_retry_at(infra_retries, now_ms) }),
        QueueRetryRequest::BlockedBackoff { count, poll_ms } => {
            json!({ "ok": true, "delayMs": blocked_backoff(count, poll_ms) })
        }
        QueueRetryRequest::RequeueKey { original, sequence } => {
            json!({ "ok": true, "key": requeue_idempotency_key(&original, sequence) })
        }
        QueueRetryRequest::ModelLabel { summary } => {
            json!({ "ok": true, "label": model_label(&summary) })
        }
        QueueRetryRequest::DecisionPending {
            record,
            has_request,
        } => json!({ "ok": true, "pending": decision_pending(&record, has_request) }),
        QueueRetryRequest::ChooseModel {
            candidates,
            pauses,
            now_ms,
        } => {
            let (spec, start_after_ms) = choose_model(&candidates, &pauses, now_ms);
            json!({ "ok": true, "spec": spec, "startAfterMs": start_after_ms })
        }
        QueueRetryRequest::PausedUntil { pause_keys, pauses } => {
            json!({ "ok": true, "untilMs": paused_until(&pause_keys, &pauses) })
        }
        QueueRetryRequest::NextScheduleDelay {
            records,
            has_capacity,
            progressed,
            now_ms,
            poll_ms,
        } => json!({
            "ok": true,
            "delayMs": next_schedule_delay(&records, has_capacity, progressed, now_ms, poll_ms),
        }),
    }
}

/// The latest pause among a candidate's provider, model and quota keys.
pub fn paused_until(pause_keys: &[String], pauses: &std::collections::HashMap<String, i64>) -> i64 {
    pause_keys
        .iter()
        .filter_map(|key| pauses.get(key).copied())
        .max()
        .unwrap_or(0)
}

/// Choose the first free rotated candidate, or the one whose pause ends first.
pub fn choose_model(
    candidates: &[RetryCandidate],
    pauses: &std::collections::HashMap<String, i64>,
    now_ms: i64,
) -> (String, Option<i64>) {
    let mut best: Option<(String, i64)> = None;
    for candidate in candidates {
        if candidate.provider.is_empty() {
            return (candidate.spec.clone(), None);
        }
        let until = paused_until(&candidate.pause_keys, pauses);
        if until == 0 || until <= now_ms {
            return (candidate.spec.clone(), None);
        }
        if best
            .as_ref()
            .is_none_or(|(_, best_until)| until < *best_until)
        {
            best = Some((candidate.spec.clone(), until));
        }
    }
    best.map_or_else(
        || (String::new(), None),
        |(spec, until)| (spec, Some(until)),
    )
}

/// The scheduler's next wake delay for the current queue records.
pub fn next_schedule_delay(
    records: &[Value],
    has_capacity: bool,
    progressed: bool,
    now_ms: i64,
    poll_ms: i64,
) -> Option<i64> {
    if !has_capacity {
        return None;
    }
    if records.iter().any(|record| {
        record
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| matches!(status, "pending" | "planned"))
    }) {
        return Some(if progressed { 0 } else { poll_ms });
    }
    let retry_at: Vec<i64> = records
        .iter()
        .filter(|record| record.get("status").and_then(Value::as_str) == Some("blocked"))
        .map(|record| {
            record
                .get("queueBlockedRetryAt")
                .and_then(Value::as_i64)
                .unwrap_or(0)
        })
        .collect();
    if retry_at.is_empty() {
        return None;
    }
    let next = retry_at
        .iter()
        .map(|value| (value - now_ms).max(0))
        .min()
        .unwrap_or(0);
    Some(poll_ms.max(next))
}

fn model_entry(raw: &str) -> Option<RetryModel> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let at = raw.rfind('@');
    let model_part = at
        .filter(|index| *index > 0)
        .map_or(raw, |index| &raw[..index])
        .trim();
    let variant = at
        .filter(|index| *index > 0)
        .map(|index| raw[index + 1..].trim());
    if variant.is_some_and(str::is_empty) {
        return None;
    }
    let slash = model_part.find('/')?;
    if slash == 0 || slash == model_part.len() - 1 {
        return None;
    }
    let provider = model_part[..slash].trim();
    let model = model_part[slash + 1..].trim();
    if !is_identifier(provider)
        || !is_model(model)
        || variant.is_some_and(|value| !is_identifier(value))
    {
        return None;
    }
    Some(RetryModel {
        provider: provider.to_owned(),
        model: model.to_owned(),
        variant: variant.unwrap_or("").to_owned(),
        spec: format!(
            "{provider}/{model}{}",
            variant.map_or(String::new(), |value| format!("@{value}"))
        ),
    })
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && value.len() <= 300
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn is_model(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && value.len() <= 300
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-' | '/'))
}

fn allowlisted_override(
    requirement: &RetryModel,
    agent: &str,
    allowlist: &[String],
    sanitized_reader_agent: &str,
) -> bool {
    if !sanitized_reader_agent.is_empty()
        && agent.trim().to_lowercase() == sanitized_reader_agent.trim().to_lowercase()
    {
        return false;
    }
    allowlist
        .iter()
        .filter_map(|entry| model_entry(entry))
        .any(|entry| {
            entry.provider == requirement.provider
                && entry.model == requirement.model
                && (!(!entry.variant.is_empty()
                    && !requirement.variant.is_empty()
                    && entry.variant != requirement.variant))
        })
}

/// Validate `models`/`maxAttempts` and resolve the model allowlist.
pub fn validate_policy(
    job: &Value,
    allowlist: &[String],
    sanitized_reader_agent: &str,
) -> Result<Option<RetryPolicy>, RetryError> {
    let models = job.get("models");
    let has_models = models.is_some_and(|value| !value.is_null());
    let max = job.get("maxAttempts");
    let has_max = max.is_some_and(|value| !value.is_null());
    if !has_models && !has_max {
        return Ok(None);
    }
    if has_models {
        let Some(list) = models.and_then(Value::as_array) else {
            return Err(RetryError::invalid(
                "models must be a list of 1 to 8 provider/model[@variant] entries.",
            ));
        };
        if list.is_empty() || list.len() > MAX_MODELS {
            return Err(RetryError::invalid(
                "models must be a list of 1 to 8 provider/model[@variant] entries.",
            ));
        }
    }
    if has_max {
        let valid = max
            .and_then(Value::as_u64)
            .is_some_and(|value| (1..=MAX_ATTEMPTS).contains(&value));
        if !valid {
            return Err(RetryError::invalid(format!(
                "maxAttempts must be an integer from 1 to {MAX_ATTEMPTS}; got {}.",
                max.map_or_else(|| "null".into(), Value::to_string)
            )));
        }
    }
    let mut parsed = Vec::new();
    if has_models {
        let agent = job.get("agent").and_then(Value::as_str).unwrap_or("");
        for entry in models.and_then(Value::as_array).into_iter().flatten() {
            let Some(raw) = entry.as_str() else {
                return Err(RetryError::invalid(format!(
                    "models entry {} is not in provider/model[@variant] form.",
                    entry
                )));
            };
            let Some(model) = model_entry(raw) else {
                return Err(RetryError::invalid(format!(
                    "models entry {} is not in provider/model[@variant] form.",
                    Value::String(raw.to_owned())
                )));
            };
            if !allowlisted_override(&model, agent, allowlist, sanitized_reader_agent) {
                let available = if allowlist.is_empty() {
                    "empty: managed profiles only".to_owned()
                } else {
                    allowlist.join(", ")
                };
                return Err(RetryError::not_allowlisted(format!(
                    "models entry {} is not in CODEX_OPENCODE_MODEL_ALLOWLIST ({}), or agent {} cannot be overridden.",
                    model.spec,
                    available,
                    if agent.is_empty() { "?" } else { agent }
                )));
            }
            parsed.push(model);
        }
    }
    Ok(Some(RetryPolicy {
        models: parsed,
        max_attempts: max.and_then(Value::as_u64).unwrap_or(DEFAULT_ATTEMPTS),
    }))
}

/// Apply a validated retry policy to a job and pin its first model.
pub fn apply_policy(
    job: &Value,
    parent_job_id: &str,
    queue_mode: &str,
    has_write_intent: bool,
    allowlist: &[String],
    sanitized_reader_agent: &str,
) -> Result<(Option<RetryPolicy>, Value), RetryError> {
    let Some(checked) = validate_policy(job, allowlist, sanitized_reader_agent)? else {
        return Ok((None, job.clone()));
    };
    if queue_mode != "sqlite" {
        return Err(RetryError::not_applicable(
            "retry_policy_not_applicable",
            format!(
                "models/maxAttempts need CODEX_OPENCODE_QUEUE_MODE=sqlite (the queue mode is {queue_mode}): a retry is a requeue of the stored request, which the other modes drop."
            ),
        ));
    }
    if !parent_job_id.is_empty() {
        return Err(RetryError::not_applicable(
            "retry_policy_not_applicable",
            "A pipeline job is retried by its pipeline, not by models/maxAttempts.",
        ));
    }
    if job
        .get("sanitizedWorkspace")
        .is_some_and(|value| !value.is_null())
    {
        return Err(RetryError::not_applicable(
            "retry_policy_not_applicable",
            "A sanitized-workspace job always runs the bridge's reader model; models/maxAttempts do not apply.",
        ));
    }
    if job.get("orchestratorMode").and_then(Value::as_str) == Some("contractor") {
        return Err(RetryError::not_applicable(
            "retry_policy_not_applicable",
            "A contractor job cannot be replayed (its authorization token is never stored), so it cannot be retried.",
        ));
    }
    if job.get("codexProfile").is_some()
        && checked.models.iter().any(|model| model.provider != "codex")
    {
        return Err(RetryError::not_applicable(
            "codex_profile_requires_codex",
            "All retry models must use the managed Codex runner when codexProfile is set.",
        ));
    }
    if job.get("runnerProfile").is_some()
        && checked.models.first().is_some_and(|first| {
            checked
                .models
                .iter()
                .any(|model| model.provider != first.provider)
        })
    {
        return Err(RetryError::not_applicable(
            "worker_profile_runner_mismatch",
            "All retry models must use the same runner provider when runnerProfile is set.",
        ));
    }
    let requirement = job
        .get("scopeContract")
        .and_then(|contract| contract.get("modelRequirement"));
    if !checked.models.is_empty()
        && let Some(requirement) = requirement.and_then(Value::as_object)
    {
        let provider = requirement
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("");
        let model = requirement
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("");
        let variant = requirement.get("variant").and_then(Value::as_str);
        let matches = checked.models.iter().any(|entry| {
            entry.provider == provider
                && entry.model == model
                && variant.is_none_or(|wanted| entry.variant == wanted)
        });
        if !matches {
            return Err(RetryError::invalid(format!(
                "scopeContract.modelRequirement {provider}/{model} is not one of models; give the model order in models only."
            )));
        }
        return Ok((Some(checked), job.clone()));
    }
    if checked.models.is_empty() {
        return Ok((Some(checked), job.clone()));
    }
    let mut output = job.clone();
    let Some(object) = output.as_object_mut() else {
        return Err(RetryError::invalid("job must be an object."));
    };
    let mut scope_contract = object
        .get("scopeContract")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| {
            let mut value = serde_json::Map::new();
            value.insert(
                "mode".into(),
                Value::String(if has_write_intent { "write" } else { "read" }.into()),
            );
            value
        });
    let first = &checked.models[0];
    let mut requirement = serde_json::Map::new();
    requirement.insert("provider".into(), Value::String(first.provider.clone()));
    requirement.insert("model".into(), Value::String(first.model.clone()));
    if !first.variant.is_empty() {
        requirement.insert("variant".into(), Value::String(first.variant.clone()));
    }
    scope_contract.insert("modelRequirement".into(), Value::Object(requirement));
    object.insert("scopeContract".into(), Value::Object(scope_contract));
    Ok((Some(checked), output))
}

/// Exponential retry delay for auto-integration rounds.
pub fn auto_integration_delay(round: i64, self_test: bool) -> i64 {
    let base: f64 = if self_test { 25.0 } else { 5_000.0 };
    ((base * 12.0).min(base * 2.0_f64.powi(round.clamp(0, 32) as i32))) as i64
}

/// Absolute timestamp for an uncounted infrastructure retry (45 s, 90 s, 180 s).
pub fn infra_retry_at(infra_retries: i64, now_ms: i64) -> i64 {
    now_ms.saturating_add(
        INFRA_RETRY_BASE_MS.saturating_mul(1_i64 << infra_retries.clamp(0, 16) as u32),
    )
}

/// Doubling wait for a job blocked by a queue or workspace conflict.
pub fn blocked_backoff(count: i64, poll_ms: i64) -> i64 {
    let count = count.max(1);
    let exponent = (count - 1).min(i64::from(BLOCKED_BACKOFF_SHIFT_CAP)) as u32;
    MAX_BLOCKED_BACKOFF_MS.min(poll_ms.max(1).saturating_mul(1_i64 << exponent))
}

/// Deterministic idempotency key for a requeued job.
pub fn requeue_idempotency_key(original: &Value, sequence: i64) -> String {
    let mut base = original
        .get("idempotencyKey")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            original
                .get("jobId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default();
    let previous_sequence = original.get("requeueSequence").and_then(Value::as_i64);
    let requeued_from = original
        .get("requeuedFrom")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !requeued_from.is_empty()
        && let Some(previous) = previous_sequence.filter(|value| *value > 0)
    {
        let suffix = format!(":requeue:{previous}");
        if base.ends_with(&suffix) {
            base.truncate(base.len() - suffix.len());
        }
    }
    let suffix = format!(":requeue:{sequence}");
    if base.len() + suffix.len() <= REQUESUE_KEY_MAX {
        return format!("{base}{suffix}");
    }
    let digest = Sha256::digest(base.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in digest.iter().take(8) {
        let _ = write!(hex, "{byte:02x}");
    }
    let prefix = REQUESUE_KEY_MAX - suffix.len() - hex.len() - 1;
    format!("{}~{}{}", &base[..prefix.min(base.len())], hex, suffix)
}

/// The model label stored in retry history and logs.
pub fn model_label(summary: &Value) -> String {
    let configured = summary.get("configuredModel").and_then(Value::as_str);
    if let Some(model) = configured.filter(|value| !value.is_empty()) {
        return format!(
            "{}/{}",
            summary
                .get("configuredProvider")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("?"),
            model
        );
    }
    if let Some(model) = summary
        .get("scopeContract")
        .and_then(|contract| contract.get("modelRequirement"))
        .and_then(|requirement| requirement.get("model"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return format!(
            "{}/{}",
            summary
                .get("scopeContract")
                .and_then(|contract| contract.get("modelRequirement"))
                .and_then(|requirement| requirement.get("provider"))
                .and_then(Value::as_str)
                .unwrap_or(""),
            model
        );
    }
    "profile model".into()
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Null) | None => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::Array(value)) => !value.is_empty(),
        Some(Value::Object(_)) => true,
    }
}

/// Whether a terminal row still needs a retry-policy decision.
pub fn decision_pending(record: &Value, has_request: bool) -> bool {
    let status = record.get("status").and_then(Value::as_str).unwrap_or("");
    has_request
        && matches!(status, "failed" | "interrupted")
        && !truthy(record.get("parentJobId"))
        && !record
            .get("cancellationRequested")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        && !truthy(record.get("cancellationRequestedAt"))
        && !truthy(record.get("requeuedAs"))
        && record.get("completionOutcome").and_then(Value::as_str) != Some("gave_up")
        && !truthy(record.get("retryDecisionOutcome"))
        && (record
            .get("request")
            .and_then(|request| request.get("models"))
            .is_some()
            || truthy(
                record
                    .get("request")
                    .and_then(|request| request.get("maxAttempts")),
            )
            || truthy(record.get("maxAttempts"))
            || truthy(record.get("retryAttempt"))
            || truthy(record.get("retryDeferredAt")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_validation_resolves_allowlist_and_limits() {
        let policy = validate_policy(
            &json!({ "agent": "builder", "models": ["demo/review@low"], "maxAttempts": 3 }),
            &["demo/review@low".into()],
            "reader",
        )
        .unwrap()
        .unwrap();
        assert_eq!(policy.max_attempts, 3);
        assert_eq!(policy.models[0].spec, "demo/review@low");
        assert!(validate_policy(&json!({ "models": [] }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "maxAttempts": 11 }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "models": ["bad"] }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "models": ["demo/review"] }), &[], "reader").is_err());
        assert!(
            validate_policy(
                &json!({ "agent": "reader", "models": ["demo/review"] }),
                &["demo/review".into()],
                "reader"
            )
            .is_err()
        );
    }

    #[test]
    fn policy_application_pins_the_first_model_and_refuses_inapplicable_jobs() {
        let (_, job) = apply_policy(
            &json!({ "agent": "builder", "write": true, "models": ["demo/review@low", "demo/other"] }),
            "",
            "sqlite",
            true,
            &["demo/review@low".into(), "demo/other".into()],
            "reader",
        )
        .unwrap();
        assert_eq!(job["scopeContract"]["mode"], "write");
        assert_eq!(job["scopeContract"]["modelRequirement"]["provider"], "demo");
        assert_eq!(job["scopeContract"]["modelRequirement"]["variant"], "low");
        for (job, parent, mode) in [
            (json!({ "models": ["demo/review"] }), "", "memory"),
            (json!({ "models": ["demo/review"] }), "parent", "sqlite"),
            (
                json!({ "models": ["demo/review"], "sanitizedWorkspace": { "root": "x" } }),
                "",
                "sqlite",
            ),
            (
                json!({ "models": ["demo/review"], "orchestratorMode": "contractor" }),
                "",
                "sqlite",
            ),
        ] {
            assert!(
                apply_policy(&job, parent, mode, false, &["demo/review".into()], "reader").is_err()
            );
        }
    }

    #[test]
    fn backoff_and_keys_are_bounded_and_deterministic() {
        assert_eq!(auto_integration_delay(0, false), 5_000);
        assert_eq!(auto_integration_delay(3, false), 40_000);
        assert_eq!(auto_integration_delay(10, false), 60_000);
        assert_eq!(auto_integration_delay(0, true), 25);
        assert_eq!(infra_retry_at(0, 1_000), 46_000);
        assert_eq!(infra_retry_at(2, 1_000), 181_000);
        assert_eq!(blocked_backoff(1, 100), 100);
        assert_eq!(blocked_backoff(3, 100), 400);
        assert_eq!(blocked_backoff(30, 100), 60_000);
        assert_eq!(
            requeue_idempotency_key(&json!({ "idempotencyKey": "a", "jobId": "b" }), 1),
            "a:requeue:1"
        );
        assert_eq!(
            requeue_idempotency_key(
                &json!({ "idempotencyKey": "a:requeue:1", "requeuedFrom": "b", "requeueSequence": 1 }),
                2
            ),
            "a:requeue:2"
        );
        assert_eq!(
            requeue_idempotency_key(&json!({ "jobId": "x" }), 1),
            "x:requeue:1"
        );
        assert_eq!(
            model_label(&json!({ "configuredProvider": "demo", "configuredModel": "review" })),
            "demo/review"
        );
        assert_eq!(
            model_label(
                &json!({ "scopeContract": { "modelRequirement": { "provider": "demo", "model": "review" } } })
            ),
            "demo/review"
        );
        assert_eq!(model_label(&json!({})), "profile model");
    }

    #[test]
    fn decision_pending_covers_terminal_and_cancelled_rows() {
        assert!(decision_pending(
            &json!({ "status": "failed", "request": { "models": ["a"] } }),
            true
        ));
        assert!(decision_pending(
            &json!({ "status": "interrupted", "retryAttempt": 1 }),
            true
        ));
        assert!(!decision_pending(
            &json!({ "status": "failed", "request": { "models": ["a"] }, "requeuedAs": "x" }),
            true
        ));
        assert!(!decision_pending(&json!({ "status": "failed" }), false));
        assert!(!decision_pending(&json!({ "status": "running" }), true));
    }

    fn dispatch(value: Value) -> Value {
        handle(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn request_dispatch_covers_every_operation() {
        assert_eq!(
            dispatch(json!({ "operation": "validatePolicy", "job": {} }))["ok"],
            true
        );
        assert_eq!(
            dispatch(json!({ "operation": "applyPolicy", "job": {}, "queueMode": "sqlite" }))["ok"],
            true
        );
        assert_eq!(
            dispatch(json!({ "operation": "autoIntegrationDelay", "round": 1 }))["delayMs"],
            10_000
        );
        assert_eq!(
            dispatch(json!({ "operation": "infraRetryAt", "infraRetries": 1, "nowMs": 0 }))["atMs"],
            90_000
        );
        assert_eq!(
            dispatch(json!({ "operation": "blockedBackoff", "count": 2, "pollMs": 10 }))["delayMs"],
            20
        );
        assert_eq!(
            dispatch(
                json!({ "operation": "requeueKey", "original": { "jobId": "a" }, "sequence": 1 })
            )["key"],
            "a:requeue:1"
        );
        assert_eq!(
            dispatch(json!({ "operation": "modelLabel", "summary": {} }))["label"],
            "profile model"
        );
        assert_eq!(
            dispatch(
                json!({ "operation": "decisionPending", "record": { "status": "running" }, "hasRequest": true })
            )["pending"],
            false
        );
    }

    #[test]
    fn model_entry_and_policy_edges_are_refused() {
        let bad_models = [
            json!([""]),
            json!(["demo/review@"]),
            json!(["demo"]),
            json!(["/review"]),
            json!(["demo/"]),
            json!(["-demo/review"]),
            json!(["demo/re view"]),
            json!(["demo/review@bad variant"]),
            json!([1]),
            json!((0..9).map(|_| "demo/review").collect::<Vec<_>>()),
        ];
        for models in bad_models {
            assert!(validate_policy(&json!({ "models": models }), &[], "reader").is_err());
        }
        assert!(validate_policy(&json!({ "models": "demo/review" }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "maxAttempts": 0 }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "maxAttempts": 1.5 }), &[], "reader").is_err());
        assert!(validate_policy(&json!({ "models": ["demo/review"] }), &[], "reader").is_err());
        assert!(
            validate_policy(
                &json!({ "models": ["demo/review"] }),
                &["other/model".into()],
                "reader"
            )
            .is_err()
        );
        assert!(
            validate_policy(
                &json!({ "agent": "reader", "models": ["demo/review"] }),
                &["demo/review".into()],
                "reader"
            )
            .is_err()
        );
        let no_policy = validate_policy(&json!({}), &[], "reader").unwrap();
        assert!(no_policy.is_none());
    }

    #[test]
    fn policy_application_covers_policy_only_and_evidence_branches() {
        let allow = ["demo/review".to_owned(), "codex/sol".to_owned()];
        let (policy, unchanged) = apply_policy(&json!({ "maxAttempts": 3, "scopeContract": { "modelRequirement": { "provider": "demo", "model": "review" } } }), "", "sqlite", false, &allow, "reader").unwrap();
        assert_eq!(policy.unwrap().models.len(), 0);
        assert_eq!(
            unchanged["scopeContract"]["modelRequirement"]["model"],
            "review"
        );
        let (_, job) = apply_policy(
            &json!({ "models": ["codex/sol"], "codexProfile": "p", "runnerProfile": "p" }),
            "",
            "sqlite",
            false,
            &allow,
            "reader",
        )
        .unwrap();
        assert_eq!(
            job["scopeContract"]["modelRequirement"]["provider"],
            "codex"
        );
        assert!(apply_policy(&json!({ "models": ["demo/review"], "scopeContract": { "modelRequirement": { "provider": "demo", "model": "other" } } }), "", "sqlite", false, &allow, "reader").is_err());
        assert!(
            apply_policy(
                &json!({ "models": ["demo/review"] }),
                "",
                "memory",
                false,
                &allow,
                "reader"
            )
            .is_err()
        );
    }

    #[test]
    fn requeue_keys_labels_and_pending_truthiness_cover_edges() {
        let long = "x".repeat(250);
        let key = requeue_idempotency_key(&json!({ "idempotencyKey": long, "jobId": "b" }), 7);
        assert!(key.len() <= 200);
        assert!(key.contains(":requeue:7"));
        let key = requeue_idempotency_key(
            &json!({ "idempotencyKey": "a:requeue:2", "requeuedFrom": "b", "requeueSequence": 2 }),
            3,
        );
        assert_eq!(key, "a:requeue:3");
        assert_eq!(
            model_label(&json!({ "configuredProvider": "demo", "configuredModel": "" })),
            "profile model"
        );
        assert_eq!(
            model_label(
                &json!({ "scopeContract": { "modelRequirement": { "provider": "", "model": "review" } } })
            ),
            "/review"
        );
        assert!(decision_pending(
            &json!({ "status": "failed", "retryDecisionOutcome": "", "retryAttempt": 1 }),
            true
        ));
        assert!(!decision_pending(
            &json!({ "status": "failed", "retryDecisionOutcome": "requeued", "retryAttempt": 1 }),
            true
        ));
        assert!(!decision_pending(
            &json!({ "status": "failed", "cancellationRequestedAt": "now", "retryAttempt": 1 }),
            true
        ));
        assert_eq!(blocked_backoff(0, 0), 1);
    }

    #[test]
    fn pause_aware_model_choice_and_scheduler_delay_cover_branches() {
        let mut pauses = HashMap::new();
        pauses.insert("p".to_owned(), 100);
        pauses.insert("p/m".to_owned(), 50);
        assert_eq!(paused_until(&[], &pauses), 0);
        assert_eq!(paused_until(&["p".into(), "p/m".into()], &pauses), 100);
        let candidates = vec![
            RetryCandidate {
                spec: "a".into(),
                provider: "a".into(),
                pause_keys: vec!["a".into()],
            },
            RetryCandidate {
                spec: "b".into(),
                provider: "b".into(),
                pause_keys: vec!["b".into()],
            },
        ];
        assert_eq!(
            choose_model(&candidates[0..1], &pauses, 0),
            ("a".into(), None)
        );
        let all = HashMap::from([("a".to_owned(), 30), ("b".to_owned(), 20)]);
        assert_eq!(choose_model(&candidates, &all, 10), ("b".into(), Some(20)));
        assert_eq!(choose_model(&[], &pauses, 0), (String::new(), None));
        let fallback = vec![RetryCandidate {
            spec: "".into(),
            provider: "".into(),
            pause_keys: vec![],
        }];
        assert_eq!(choose_model(&fallback, &pauses, 0), ("".into(), None));

        assert_eq!(next_schedule_delay(&[], true, true, 1_000, 250), None);
        assert_eq!(next_schedule_delay(&[], false, true, 1_000, 250), None);
        assert_eq!(
            next_schedule_delay(&[json!({"status":"pending"})], true, true, 1_000, 250),
            Some(0)
        );
        assert_eq!(
            next_schedule_delay(&[json!({"status":"planned"})], true, false, 1_000, 250),
            Some(250)
        );
        assert_eq!(
            next_schedule_delay(
                &[json!({"status":"blocked","queueBlockedRetryAt":1_100})],
                true,
                false,
                1_000,
                250
            ),
            Some(250)
        );
        assert_eq!(
            next_schedule_delay(
                &[json!({"status":"blocked","queueBlockedRetryAt":3_000})],
                true,
                false,
                1_000,
                250
            ),
            Some(2_000)
        );
        assert_eq!(
            next_schedule_delay(&[json!({"status":"completed"})], true, true, 1_000, 250),
            None
        );

        assert_eq!(
            dispatch(json!({ "operation": "chooseModel", "candidates": [], "nowMs": 0 }))["spec"],
            ""
        );
        assert_eq!(
            dispatch(
                json!({ "operation": "pausedUntil", "pauseKeys": ["a"], "pauses": { "a": 7 } })
            )["untilMs"],
            7
        );
        assert_eq!(
            dispatch(
                json!({ "operation": "nextScheduleDelay", "records": [], "hasCapacity": true, "progressed": true, "nowMs": 0, "pollMs": 1 })
            )["delayMs"],
            Value::Null
        );
    }
}
