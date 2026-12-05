use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;
use url::Url;

use super::{
    ApprovedRoute, DUPLICATE_ORIGIN, EXPLICIT_HTTPS, INVALID_BASE_PATH, INVALID_ENTRY,
    INVALID_POLICY, ProviderRouteError, RESPONSES_ROUTE_ADAPTER, ROUTE_ADAPTER, ROUTE_PROVIDER_ID,
    SECURE_HTTPS,
};

/// Parse and normalize a raw policy value (a JSON string containing the route array).
pub fn parse_provider_routes(raw: &Value) -> Result<Vec<ApprovedRoute>, ProviderRouteError> {
    let Value::String(text) = raw else {
        return Err(ProviderRouteError::invalid(INVALID_POLICY));
    };
    let value: Value =
        serde_json::from_str(text).map_err(|_| ProviderRouteError::invalid(INVALID_POLICY))?;
    parse_value(&value)
}

fn parse_value(value: &Value) -> Result<Vec<ApprovedRoute>, ProviderRouteError> {
    let Value::Array(entries) = value else {
        return Err(ProviderRouteError::invalid(INVALID_POLICY));
    };
    if entries.is_empty() || entries.len() > 32 {
        return Err(ProviderRouteError::invalid(INVALID_POLICY));
    }
    let mut routes = Vec::with_capacity(entries.len());
    let mut seen = HashSet::new();
    for entry in entries {
        let Value::Object(entry) = entry else {
            return Err(ProviderRouteError::invalid(INVALID_ENTRY));
        };
        let route = parse_entry(entry)?;
        let key = (route.provider.clone(), route.model.clone());
        if !seen.insert(key) {
            return Err(ProviderRouteError::invalid(DUPLICATE_ORIGIN));
        }
        routes.push(route);
    }
    Ok(routes)
}

fn parse_entry(entry: &Map<String, Value>) -> Result<ApprovedRoute, ProviderRouteError> {
    const ALLOWED: [&str; 9] = [
        "provider",
        "model",
        "adapter",
        "origin",
        "basePath",
        "apiKeyEnv",
        "apiKeyProfile",
        "automaticFallback",
        "outputTokenLimitField",
    ];
    if entry.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return Err(ProviderRouteError::invalid(INVALID_ENTRY));
    }
    let provider = entry
        .get("provider")
        .and_then(Value::as_str)
        .filter(|value| is_identifier(value) && *value != ROUTE_PROVIDER_ID)
        .ok_or(ProviderRouteError::invalid(INVALID_ENTRY))?;
    let model = entry
        .get("model")
        .and_then(Value::as_str)
        .filter(|value| is_model(value))
        .ok_or(ProviderRouteError::invalid(INVALID_ENTRY))?;
    let adapter = entry
        .get("adapter")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, ROUTE_ADAPTER | RESPONSES_ROUTE_ADAPTER))
        .ok_or(ProviderRouteError::invalid(INVALID_ENTRY))?;
    let origin = entry
        .get("origin")
        .and_then(Value::as_str)
        .ok_or(ProviderRouteError::invalid(INVALID_ENTRY))?;

    let api_key_env = optional_string(entry, "apiKeyEnv")?;
    if let Some(value) = &api_key_env
        && !is_environment_name(value)
    {
        return Err(ProviderRouteError::invalid(INVALID_ENTRY));
    }
    let api_key_profile = optional_string(entry, "apiKeyProfile")?;
    if let Some(value) = &api_key_profile
        && (!is_profile_id(value) || api_key_env.is_none())
    {
        return Err(ProviderRouteError::invalid(INVALID_ENTRY));
    }
    let automatic_fallback = optional_bool(entry, "automaticFallback")?;
    let responses = adapter == RESPONSES_ROUTE_ADAPTER;
    let output_token_limit_field = optional_string(entry, "outputTokenLimitField")?;
    if let Some(value) = &output_token_limit_field
        && !(if responses {
            value == "max_output_tokens"
        } else {
            matches!(value.as_str(), "max_tokens" | "max_completion_tokens")
        })
    {
        return Err(ProviderRouteError::invalid(INVALID_ENTRY));
    }
    let base_path = optional_string(entry, "basePath")
        .map_err(|_| ProviderRouteError::invalid(INVALID_BASE_PATH))?;
    if (responses && base_path.is_none())
        || base_path.as_deref().is_some_and(|path| !is_base_path(path))
    {
        return Err(ProviderRouteError::invalid(INVALID_BASE_PATH));
    }

    let url = https_url(origin)?;
    if url.path() != "/" {
        return Err(ProviderRouteError::invalid(DUPLICATE_ORIGIN));
    }
    Ok(ApprovedRoute {
        provider: provider.to_owned(),
        model: model.to_owned(),
        adapter: adapter.to_owned(),
        origin: url.origin().ascii_serialization(),
        base_path,
        api_key_env,
        api_key_profile,
        automatic_fallback,
        output_token_limit_field,
    })
}

fn is_base_path(value: &str) -> bool {
    value == "/"
        || value.strip_prefix('/').is_some_and(|tail| {
            tail.split('/').all(|segment| {
                !matches!(segment, "" | "." | "..")
                    && segment
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '~' | '-'))
            })
        })
}

fn optional_string(
    entry: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ProviderRouteError> {
    match entry.get(key) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ProviderRouteError::invalid(INVALID_ENTRY)),
    }
}

fn optional_bool(
    entry: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, ProviderRouteError> {
    match entry.get(key) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ProviderRouteError::invalid(INVALID_ENTRY)),
    }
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

fn is_profile_id(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && value.len() <= 64
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
}

fn is_environment_name(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (3..=128).contains(&value.len())
        && (first.is_ascii_uppercase() || first == '_')
        && chars.all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
}

pub(super) fn https_url(value: &str) -> Result<Url, ProviderRouteError> {
    if value
        .chars()
        .any(|ch| ch.is_whitespace() || matches!(ch, '\\' | '?' | '#'))
    {
        return Err(ProviderRouteError::invalid(EXPLICIT_HTTPS));
    }
    let url = Url::parse(value).map_err(|_| ProviderRouteError::invalid(EXPLICIT_HTTPS))?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(ProviderRouteError::invalid(SECURE_HTTPS));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(ProviderRouteError::invalid(EXPLICIT_HTTPS));
    }
    Ok(url)
}

/// Compute the persisted SHA-256 fingerprint for already-normalized routes.
pub fn bind_provider_route_policy(routes: &[ApprovedRoute]) -> Result<String, ProviderRouteError> {
    if routes.is_empty() {
        return Ok(String::new());
    }
    let mut ordered: Vec<&ApprovedRoute> = routes.iter().collect();
    ordered.sort_by(|left, right| {
        left.provider
            .cmp(&right.provider)
            .then_with(|| left.model.cmp(&right.model))
    });
    let fields: Vec<Value> = ordered
        .into_iter()
        .map(|route| {
            let mut fields = vec![
                Value::String(route.provider.clone()),
                Value::String(route.model.clone()),
                Value::String(route.adapter.clone()),
                Value::String(route.origin.clone()),
                Value::String(route.api_key_env.clone().unwrap_or_default()),
                Value::Bool(route.automatic_fallback == Some(true)),
            ];
            if let Some(profile) = &route.api_key_profile {
                fields.push(Value::String(profile.clone()));
            }
            if let Some(field) = &route.output_token_limit_field {
                fields.push(json!({ "outputTokenLimitField": field }));
            }
            if let Some(path) = &route.base_path {
                fields.push(json!({ "basePath": path }));
            }
            Value::Array(fields)
        })
        .collect();
    let serialized =
        serde_json::to_string(&fields).map_err(|_| ProviderRouteError::invalid(INVALID_POLICY))?;
    let digest = Sha256::digest(serialized.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}
