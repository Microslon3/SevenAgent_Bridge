//! Project agent policy normalization, job policy application and prompt formatting.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::path_scope::{SERIAL_ONLY_PATHS, normalize_lock_path, normalize_lock_path_list_plain};

const DEFAULT_FORBIDDEN_EDIT_PATHS: &[&str] = &[
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
    "*.pem",
    "**/*.pem",
    "*.key",
    "**/*.key",
    "secrets/**",
    "**/secrets/**",
    ".git",
    ".git/**",
    "**/.git",
    "**/.git/**",
];

const DEFAULT_SHARED_FILE_PATHS: &[&str] = &[
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "tsconfig.json",
    "packages/shared/**",
    "schema/**",
    "migrations/**",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "requirements-dev.txt",
    "Pipfile",
    "Pipfile.lock",
    "poetry.lock",
    "uv.lock",
    "conftest.py",
    "tests/conftest.py",
    "CMakeLists.txt",
];

/// A native Scope Contract request from the Node frontend.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ScopeContractRequest {
    /// Validate and normalize `.mcp/agent-policy.json`.
    NormalizePolicy { raw: Value },
    /// Apply a normalized project policy to job inputs.
    ApplyPolicy {
        jobs: Vec<Value>,
        policy: Value,
        #[serde(default)]
        allow_ownership_inference: bool,
    },
    /// Format a normalized Scope Contract for an agent prompt.
    FormatContract {
        contract: Value,
        #[serde(default)]
        spell_map: Value,
    },
}

/// Apply one Scope Contract request.
///
/// ```
/// use bridge_core::scope_contract::{ScopeContractRequest, handle};
/// let request: ScopeContractRequest = serde_json::from_value(serde_json::json!({
///     "operation": "normalizePolicy",
///     "raw": {"version": 1, "sharedFiles": ["src/shared/**"]}
/// })).unwrap();
/// let outcome = handle(request);
/// assert_eq!(outcome["ok"], true);
/// assert_eq!(outcome["policy"]["sharedFiles"][0], "package.json");
/// ```
pub fn handle(request: ScopeContractRequest) -> Value {
    match request {
        ScopeContractRequest::NormalizePolicy { raw } => match normalize_policy(&raw) {
            Ok(policy) => json!({ "ok": true, "policy": policy }),
            Err(error) => json!({
                "ok": false,
                "errorType": "project_policy_invalid",
                "error": error,
            }),
        },
        ScopeContractRequest::ApplyPolicy {
            jobs,
            policy,
            allow_ownership_inference,
        } => match apply_policy(&jobs, &policy, allow_ownership_inference) {
            Ok(jobs) => json!({ "ok": true, "jobs": jobs }),
            Err(error) => json!({
                "ok": false,
                "errorType": "scope_policy_invalid",
                "error": error,
            }),
        },
        ScopeContractRequest::FormatContract {
            contract,
            spell_map,
        } => {
            json!({ "ok": true, "text": format_contract(&contract, &spell_map) })
        }
    }
}

fn default_list(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

fn policy_list(policy: &Map<String, Value>, key: &str) -> Vec<String> {
    strings_from_value(policy.get(key))
}

fn strings_from_value(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|item| !item.is_empty())
            .map(str::to_owned)
            .collect(),
        Some(Value::String(item)) if !item.is_empty() => vec![item.clone()],
        _ => Vec::new(),
    }
}

fn merge_lists(values: &[Vec<String>]) -> Vec<String> {
    let mut merged = Vec::new();
    for value in values {
        merged.extend(value.iter().cloned());
    }
    normalize_lock_path_list_plain(&merged)
}

fn first_non_empty(values: &[Vec<String>]) -> Vec<String> {
    for value in values {
        let normalized = normalize_lock_path_list_plain(value);
        if !normalized.is_empty() {
            return normalized;
        }
    }
    Vec::new()
}

fn policy_invalid(message: &str) -> String {
    message.to_owned()
}

/// Validate and normalize a project agent policy.
pub fn normalize_policy(raw: &Value) -> Result<Value, String> {
    let Some(object) = raw.as_object() else {
        return Err(policy_invalid("Project policy must be a JSON object."));
    };
    const ALLOWED: [&str; 8] = [
        "version",
        "owners",
        "sharedFiles",
        "contracts",
        "serialOnly",
        "forbiddenEdits",
        "finalValidationCommand",
        "requiresWorktrees",
    ];
    if object.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return Err(policy_invalid("Project policy contains an unknown field."));
    }
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(policy_invalid("Project policy version must be 1."));
    }
    let owners = match object.get("owners") {
        None => Map::new(),
        Some(Value::Object(owners)) => owners.clone(),
        Some(_) => return Err(policy_invalid("Project policy owners must be an object.")),
    };
    let mut normalized_owners = Map::new();
    for (key, value) in owners {
        let key = normalize_lock_path(&key);
        if key.is_empty() {
            continue;
        }
        let valid = match &value {
            Value::String(_) => Some(value.clone()),
            Value::Array(items) if items.iter().all(Value::is_string) => Some(value.clone()),
            _ => None,
        };
        let Some(value) = valid else {
            return Err(policy_invalid(
                "Project policy owners must map to a string or string array.",
            ));
        };
        normalized_owners.insert(key, value);
    }
    for key in ["sharedFiles", "contracts", "serialOnly", "forbiddenEdits"] {
        if let Some(value) = object.get(key)
            && (!value.is_array()
                || value
                    .as_array()
                    .is_some_and(|items| !items.iter().all(Value::is_string)))
        {
            return Err(policy_invalid(
                "Project policy path lists must be arrays of strings.",
            ));
        }
    }
    if let Some(command) = object.get("finalValidationCommand")
        && (!command.is_string() || command.as_str().is_some_and(|value| value.len() > 4096))
    {
        return Err(policy_invalid(
            "Project policy finalValidationCommand must be a string up to 4096 characters.",
        ));
    }
    if let Some(value) = object.get("requiresWorktrees")
        && !value.is_boolean()
    {
        return Err(policy_invalid(
            "Project policy requiresWorktrees must be boolean.",
        ));
    }
    let shared_files = merge_lists(&[
        default_list(DEFAULT_SHARED_FILE_PATHS),
        policy_list(object, "sharedFiles"),
        policy_list(object, "contracts"),
    ]);
    let serial_only = merge_lists(&[
        default_list(SERIAL_ONLY_PATHS),
        policy_list(object, "serialOnly"),
    ]);
    let forbidden_edits = merge_lists(&[
        default_list(DEFAULT_FORBIDDEN_EDIT_PATHS),
        policy_list(object, "forbiddenEdits"),
    ]);
    Ok(json!({
        "owners": normalized_owners,
        "sharedFiles": shared_files,
        "serialOnly": serial_only,
        "forbiddenEdits": forbidden_edits,
        "finalValidationCommand": object.get("finalValidationCommand").and_then(Value::as_str).unwrap_or("").trim(),
        "requiresWorktrees": if object.get("requiresWorktrees").and_then(Value::as_bool) == Some(true) { Value::Bool(true) } else { Value::Null },
    }))
}

fn object<'a>(value: &'a Value, key: &str) -> Option<&'a Map<String, Value>> {
    value.get(key).and_then(Value::as_object)
}

fn nested_list(value: Option<&Map<String, Value>>, key: &str) -> Vec<String> {
    value.map_or_else(Vec::new, |object| strings_from_value(object.get(key)))
}

fn scope_list(job: &Value, key: &str) -> Vec<String> {
    let values = [
        object(job, "scope").and_then(|scope| scope.get(key)),
        job.get("scopeContract")
            .and_then(|contract| contract.get("scope"))
            .and_then(Value::as_object)
            .and_then(|scope| scope.get(key)),
        object(job, "delegation")
            .and_then(|delegation| delegation.get("scopeContract"))
            .and_then(|contract| contract.get("scope"))
            .and_then(Value::as_object)
            .and_then(|scope| scope.get(key)),
    ];
    values
        .into_iter()
        .find(Option::is_some)
        .map_or_else(Vec::new, |value| strings_from_value(value))
}

fn delegation_list(job: &Value, key: &str) -> Vec<String> {
    object(job, "delegation").map_or_else(Vec::new, |delegation| {
        strings_from_value(delegation.get(key))
    })
}

fn owner_matches(value: &Value, owner: &str) -> bool {
    match value {
        Value::String(value) => value.trim() == owner,
        Value::Array(items) => items
            .iter()
            .any(|item| item.as_str().is_some_and(|value| value.trim() == owner)),
        _ => false,
    }
}

/// Apply a normalized project policy to jobs.
pub fn apply_policy(
    jobs: &[Value],
    policy: &Value,
    allow_ownership_inference: bool,
) -> Result<Vec<Value>, String> {
    let policy = policy
        .as_object()
        .ok_or_else(|| policy_invalid("Normalized project policy must be an object."))?;
    let owners = policy
        .get("owners")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let policy_forbidden = policy_list(policy, "forbiddenEdits");
    let policy_shared = policy_list(policy, "sharedFiles");
    let policy_serial = policy_list(policy, "serialOnly");
    let mut result = Vec::with_capacity(jobs.len());
    for job in jobs {
        let job_object = job
            .as_object()
            .ok_or_else(|| policy_invalid("Each job must be a JSON object."))?;
        let owner = ["owner", "role", "agent"]
            .iter()
            .find_map(|key| job.get(*key).and_then(Value::as_str))
            .unwrap_or("")
            .trim()
            .to_owned();
        let owned_paths: Vec<String> = owners
            .iter()
            .filter(|(_, value)| owner_matches(value, &owner))
            .map(|(key, _)| key.clone())
            .collect();
        let other_owner_paths: Vec<String> = owners
            .iter()
            .filter(|(_, value)| !owner_matches(value, &owner))
            .map(|(key, _)| key.clone())
            .collect();
        let write_scope = if job.get("scope").is_some_and(Value::is_object) {
            scope_list(job, "write")
        } else if job.get("scopeContract").is_some() {
            nested_list(
                job.get("scopeContract")
                    .and_then(Value::as_object)
                    .and_then(|value| value.get("scope"))
                    .and_then(Value::as_object),
                "write",
            )
        } else {
            object(job, "delegation")
                .and_then(|delegation| delegation.get("scopeContract"))
                .and_then(Value::as_object)
                .and_then(|contract| contract.get("scope"))
                .and_then(Value::as_object)
                .map_or_else(Vec::new, |scope| strings_from_value(scope.get("write")))
        };
        let should_infer = allow_ownership_inference
            && (job.get("write").and_then(Value::as_bool) == Some(true) || !write_scope.is_empty())
            && !owned_paths.is_empty();
        let inferred = if should_infer {
            owned_paths.clone()
        } else {
            Vec::new()
        };
        let locked_paths = first_non_empty(&[
            strings_from_value(job.get("lockedPaths")),
            strings_from_value(job.get("ownedPaths")),
            delegation_list(job, "lockedPaths"),
            inferred.clone(),
        ]);
        let allowed_edits = first_non_empty(&[
            strings_from_value(job.get("allowedEdits")),
            delegation_list(job, "allowedEdits"),
            write_scope,
            inferred,
        ]);
        let forbidden_edits = merge_lists(&[
            strings_from_value(job.get("forbiddenEdits")),
            delegation_list(job, "forbiddenEdits"),
            policy_forbidden.clone(),
            policy_shared.clone(),
            policy_serial.clone(),
            other_owner_paths,
        ]);
        let shared_files = merge_lists(&[
            strings_from_value(job.get("sharedFiles")),
            delegation_list(job, "sharedFiles"),
            policy_shared.clone(),
        ]);
        let serial_only = merge_lists(&[
            strings_from_value(job.get("serialOnly")),
            delegation_list(job, "serialOnly"),
            policy_serial.clone(),
        ]);
        let raw_contract = job
            .get("scopeContract")
            .is_some_and(|value| !value.is_null())
            || object(job, "delegation").is_some_and(|delegation| {
                delegation
                    .get("scopeContract")
                    .is_some_and(|value| !value.is_null())
            })
            || job.get("scope").is_some_and(Value::is_object)
            || object(job, "delegation")
                .is_some_and(|delegation| delegation.get("scope").is_some_and(Value::is_object));
        let scope_contract = if raw_contract {
            job.get("scopeContract").cloned().unwrap_or(Value::Null)
        } else if should_infer {
            json!({
                "agent": job.get("agent").cloned().unwrap_or(Value::Null),
                "role": owner,
                "mode": "write",
                "read": merge_lists(&[owned_paths.clone(), shared_files.clone()]),
                "write": allowed_edits.clone(),
                "allowedEdits": allowed_edits.clone(),
                "forbidden": forbidden_edits.clone(),
                "shared": shared_files.clone(),
                "serialOnly": serial_only.clone(),
                "validationCommand": job.get("validationCommand").and_then(Value::as_str)
                    .or_else(|| object(job, "delegation").and_then(|delegation| delegation.get("validationCommand")).and_then(Value::as_str))
                    .unwrap_or(""),
            })
        } else {
            job.get("scopeContract").cloned().unwrap_or(Value::Null)
        };
        let mut output = job_object.clone();
        output.insert("lockedPaths".into(), json!(locked_paths));
        output.insert("allowedEdits".into(), json!(allowed_edits));
        output.insert("forbiddenEdits".into(), json!(forbidden_edits));
        output.insert("sharedFiles".into(), json!(shared_files));
        output.insert("serialOnly".into(), json!(serial_only));
        if !scope_contract.is_null() {
            output.insert("scopeContract".into(), scope_contract);
        }
        output.insert("policyOwner".into(), Value::String(owner));
        output.insert("policyOwnedPaths".into(), json!(owned_paths));
        result.push(Value::Object(output));
    }
    Ok(result)
}

fn spell_map(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn spell_list(contract: &Map<String, Value>, key: &str, map: &Map<String, Value>) -> Vec<String> {
    strings_from_value(contract.get(key))
        .into_iter()
        .map(|value| {
            map.get(&value)
                .and_then(Value::as_str)
                .unwrap_or(&value)
                .to_owned()
        })
        .collect()
}

fn joined(values: &[String]) -> String {
    values.join(", ")
}

fn text_or(object: &Map<String, Value>, key: &str, default: &str) -> String {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(default)
        .to_owned()
}

/// Format a normalized Scope Contract for an agent prompt.
pub fn format_contract(contract: &Value, spell_map_value: &Value) -> String {
    let Some(contract) = contract.as_object() else {
        return String::new();
    };
    let map = spell_map(spell_map_value);
    let scope = contract.get("scope").and_then(Value::as_object);
    let scope_list = |key: &str| -> Vec<String> {
        scope.map_or_else(Vec::new, |scope| spell_list(scope, key, &map))
    };
    let read = scope_list("read");
    let write = scope_list("write");
    let forbidden = scope_list("forbidden");
    let allowed_edits = spell_list(contract, "allowedEdits", &map);
    let shared = spell_list(contract, "shared", &map);
    let serial_only = spell_list(contract, "serialOnly", &map);
    let actions = spell_list(contract, "actions", &map);
    let required_tools = spell_list(contract, "requiredTools", &map);
    let validation = contract.get("validation").and_then(Value::as_object);
    let required_true = |key: &str| {
        validation
            .and_then(|value| value.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    let mut lines = vec![
        format!("Agent: {}", text_or(contract, "agent", "not specified")),
        format!("Role: {}", text_or(contract, "role", "not specified")),
        format!(
            "Mode: {}",
            contract.get("mode").and_then(Value::as_str).unwrap_or("")
        ),
    ];
    if !required_tools.is_empty() {
        lines.push(format!(
            "Required tools (must be attested before dispatch): {}",
            joined(&required_tools)
        ));
    }
    if let Some(requirement) = contract.get("modelRequirement").and_then(Value::as_object) {
        lines.push(format!(
            "Required managed provider/model: {}/{}",
            requirement
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or(""),
            requirement
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
        ));
        lines.push(format!(
            "Required variant: {}",
            requirement
                .get("variant")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("not specified")
        ));
        lines.push(format!(
            "Runtime model evidence required: {}",
            if requirement
                .get("requireRuntimeEvidence")
                .and_then(Value::as_bool)
                == Some(true)
            {
                "yes"
            } else {
                "no"
            }
        ));
    }
    lines.push(format!(
        "Read paths: {}",
        if read.is_empty() {
            "not specified".into()
        } else {
            joined(&read)
        }
    ));
    lines.push(format!(
        "Write paths: {}",
        if write.is_empty() {
            "none".into()
        } else {
            joined(&write)
        }
    ));
    lines.push(format!(
        "Allowed edits: {}",
        if allowed_edits.is_empty() {
            "not specified".into()
        } else {
            joined(&allowed_edits)
        }
    ));
    lines.push(format!(
        "Forbidden paths: {}",
        if forbidden.is_empty() {
            "none".into()
        } else {
            joined(&forbidden)
        }
    ));
    lines.push(format!(
        "Shared/frozen paths: {}",
        if shared.is_empty() {
            "none".into()
        } else {
            joined(&shared)
        }
    ));
    lines.push(format!(
        "Serial-only paths: {}",
        if serial_only.is_empty() {
            "none".into()
        } else {
            joined(&serial_only)
        }
    ));
    lines.push(format!(
        "Validation command: {}",
        text_or(contract, "validationCommand", "not specified")
    ));
    if let Some(commands) = contract.get("selfCheckCommands").and_then(Value::as_array)
        && !commands.is_empty()
    {
        lines.push("Self-checks: when you finish, the bridge runs these commands in your working directory (you cannot run them). If one fails, you get another run with its output; fix what it reports then:".into());
        for command in commands {
            lines.push(format!("- {}", command.as_str().unwrap_or("")));
        }
    }
    lines.push(format!(
        "Allowed actions: {}",
        if actions.is_empty() {
            "not specified".into()
        } else {
            actions.join(", ")
        }
    ));
    lines.push(format!(
        "Validation changedFilesMustBeWithinWriteScope: {}",
        if required_true("changedFilesMustBeWithinWriteScope") {
            "yes"
        } else {
            "no"
        }
    ));
    lines.push(format!(
        "Validation forbiddenFilesMustNotChange: {}",
        if required_true("forbiddenFilesMustNotChange") {
            "yes"
        } else {
            "no"
        }
    ));
    lines.push(format!(
        "Validation readOnlyMustNotChangeFiles: {}",
        if required_true("readOnlyMustNotChangeFiles") {
            "yes"
        } else {
            "no"
        }
    ));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_normalization_merges_defaults_and_normalizes_owners() {
        let policy = normalize_policy(&json!({
            "version": 1,
            "owners": { "./src\\\\parser.js": "builder", "app": ["builder", "reviewer"] },
            "sharedFiles": ["src/shared/**"],
            "contracts": ["contracts/**"],
            "serialOnly": ["src/index.js"],
            "forbiddenEdits": ["private/**"],
            "finalValidationCommand": " npm test ",
            "requiresWorktrees": true
        }))
        .unwrap();
        assert_eq!(policy["owners"]["src/parser.js"], "builder");
        assert_eq!(policy["owners"]["app"], json!(["builder", "reviewer"]));
        assert!(
            policy["sharedFiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == "src/shared")
        );
        assert!(
            policy["sharedFiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == "contracts")
        );
        assert_eq!(policy["finalValidationCommand"], "npm test");
        assert_eq!(policy["requiresWorktrees"], true);
        for invalid in [
            json!([]),
            json!({"version": 2}),
            json!({"version": 1, "unknown": true}),
            json!({"version": 1, "owners": []}),
            json!({"version": 1, "sharedFiles": "x"}),
            json!({"version": 1, "finalValidationCommand": 1}),
            json!({"version": 1, "requiresWorktrees": "yes"}),
        ] {
            assert!(normalize_policy(&invalid).is_err());
        }
    }

    #[test]
    fn policy_application_covers_ownership_inference_and_delegation() {
        let policy = json!({
            "owners": { "src": "builder", "docs": "reviewer" },
            "sharedFiles": ["package.json"],
            "serialOnly": ["README.md"],
            "forbiddenEdits": [".env"],
            "finalValidationCommand": "",
            "requiresWorktrees": null
        });
        let jobs = vec![
            json!({ "agent": "builder", "write": true }),
            json!({ "agent": "reviewer", "scopeContract": { "scope": { "read": ["docs"] } }, "delegation": { "allowedEdits": ["docs/a"] } }),
        ];
        let adjusted = apply_policy(&jobs, &policy, true).unwrap();
        assert_eq!(adjusted[0]["policyOwner"], "builder");
        assert_eq!(adjusted[0]["policyOwnedPaths"], json!(["src"]));
        assert_eq!(adjusted[0]["allowedEdits"], json!(["src"]));
        assert!(
            adjusted[0]["forbiddenEdits"]
                .as_array()
                .unwrap()
                .iter()
                .any(|value| value == "docs")
        );
        assert_eq!(adjusted[0]["scopeContract"]["mode"], "write");
        assert_eq!(adjusted[1]["policyOwner"], "reviewer");
        assert_eq!(adjusted[1]["allowedEdits"], json!(["docs/a"]));
        assert_eq!(
            adjusted[1]["scopeContract"]["scope"]["read"],
            json!(["docs"])
        );
    }

    #[test]
    fn formatting_matches_the_default_prompt_shape() {
        let contract = json!({
            "agent": "builder",
            "role": "owner",
            "mode": "write",
            "requiredTools": ["read", "edit"],
            "modelRequirement": { "provider": "demo", "model": "review", "requireRuntimeEvidence": true },
            "scope": { "read": ["src/a"], "write": ["src"], "forbidden": [".env"] },
            "allowedEdits": ["src"],
            "shared": ["package.json"],
            "serialOnly": ["README.md"],
            "validationCommand": "npm test",
            "selfCheckCommands": ["node check.js"],
            "actions": ["build"],
            "validation": { "changedFilesMustBeWithinWriteScope": true, "forbiddenFilesMustNotChange": true, "readOnlyMustNotChangeFiles": false }
        });
        let text = format_contract(&contract, &json!({}));
        assert!(text.starts_with("Agent: builder\nRole: owner\nMode: write\n"));
        assert!(text.contains("Required managed provider/model: demo/review"));
        assert!(text.contains("Self-checks:"));
        assert!(text.contains("- node check.js"));
        assert!(text.contains("Validation readOnlyMustNotChangeFiles: no"));
        assert!(format_contract(&json!(null), &json!({})).is_empty());
    }

    fn dispatch(value: Value) -> Value {
        handle(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn request_dispatch_covers_all_operations_and_errors() {
        assert_eq!(
            dispatch(json!({ "operation": "normalizePolicy", "raw": { "version": 1 } }))["ok"],
            true
        );
        assert_eq!(
            dispatch(json!({ "operation": "normalizePolicy", "raw": { "version": 2 } }))["ok"],
            false
        );
        let policy = normalize_policy(&json!({ "version": 1 })).unwrap();
        assert_eq!(
            dispatch(json!({
                "operation": "applyPolicy", "jobs": [{ "agent": "builder" }], "policy": policy
            }))["ok"],
            true
        );
        assert_eq!(
            dispatch(json!({ "operation": "applyPolicy", "jobs": [1], "policy": {} }))["ok"],
            false
        );
        assert_eq!(
            dispatch(json!({
                "operation": "formatContract", "contract": { "scope": { "read": [], "write": [], "forbidden": [] } }
            }))["ok"],
            true
        );
    }

    #[test]
    fn policy_normalization_covers_skipped_owners_and_error_branches() {
        let policy = normalize_policy(&json!({
            "version": 1,
            "owners": { "": "builder", "src": "builder" },
            "sharedFiles": [],
            "requiresWorktrees": false
        }))
        .unwrap();
        assert_eq!(policy["owners"].as_object().unwrap().len(), 1);
        assert_eq!(policy["requiresWorktrees"], Value::Null);
        for invalid in [
            json!({ "version": 1, "owners": { "src": 1 } }),
            json!({ "version": 1, "owners": { "src": [1] } }),
            json!({ "version": 1, "sharedFiles": [1] }),
            json!({ "version": 1, "contracts": [true] }),
            json!({ "version": 1, "serialOnly": [null] }),
            json!({ "version": 1, "forbiddenEdits": [1] }),
            json!({ "version": 1, "finalValidationCommand": "x".repeat(4097) }),
        ] {
            assert!(normalize_policy(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn policy_application_covers_scope_and_delegation_variants() {
        let policy = normalize_policy(&json!({
            "version": 1,
            "owners": { "src": "builder", "docs": "reviewer" },
            "sharedFiles": [],
            "serialOnly": [],
            "forbiddenEdits": []
        }))
        .unwrap();
        let jobs = vec![
            json!({ "agent": "builder", "scope": { "write": ["src"] } }),
            json!({ "agent": "builder", "write": true, "delegation": { "validationCommand": "npm test" } }),
            json!({ "agent": "builder", "delegation": { "scope": { "write": ["src/b"] } } }),
            json!({ "agent": "reviewer", "delegation": { "scopeContract": { "scope": { "read": ["docs"], "write": ["docs/x"] } } } }),
        ];
        let adjusted = apply_policy(&jobs, &policy, true).unwrap();
        assert_eq!(adjusted[0]["allowedEdits"], json!(["src"]));
        assert!(adjusted[0].get("scopeContract").is_none());
        assert_eq!(
            adjusted[1]["scopeContract"]["validationCommand"],
            "npm test"
        );
        assert_eq!(adjusted[1]["allowedEdits"], json!(["src"]));
        assert_eq!(adjusted[2]["allowedEdits"], json!([]));
        assert_eq!(adjusted[3]["allowedEdits"], json!(["docs/x"]));
        assert!(adjusted[3].get("scopeContract").is_none());
        assert!(apply_policy(&jobs, &json!(null), false).is_err());
        assert!(apply_policy(&[json!(1)], &policy, false).is_err());
    }

    #[test]
    fn formatting_covers_defaults_and_model_variant_branches() {
        let empty = format_contract(&json!({}), &json!(null));
        assert!(empty.contains("Agent: not specified"));
        assert!(empty.contains("Read paths: not specified"));
        assert!(empty.contains("Write paths: none"));
        assert!(empty.contains("Validation changedFilesMustBeWithinWriteScope: no"));
        let contract = json!({
            "agent": "builder", "role": "owner", "mode": "read",
            "modelRequirement": { "provider": "demo", "model": "review", "variant": "", "requireRuntimeEvidence": false },
            "scope": { "read": ["src"], "write": [], "forbidden": [] },
            "allowedEdits": [], "shared": [], "serialOnly": [], "actions": [],
            "validationCommand": "",
            "validation": {}
        });
        let text = format_contract(&contract, &json!({}));
        assert!(text.contains("Required variant: not specified"));
        assert!(text.contains("Runtime model evidence required: no"));
        assert!(text.contains("Validation command: not specified"));
        assert!(text.contains("Allowed actions: not specified"));
    }
}
