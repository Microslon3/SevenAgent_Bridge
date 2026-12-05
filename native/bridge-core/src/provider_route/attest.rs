use serde_json::Value;

use super::policy::https_url;
use super::{
    ADAPTER_REJECTED, AMBIGUOUS_ROUTE, ApprovedRoute, Gateway, INVALID_POLICY, MODEL_MISMATCH,
    MODEL_UNAPPROVED, Metadata, ModelRequirement, ORIGIN_REJECTED, PROVIDER_DISABLED,
    ProviderRouteError, RESPONSES_ROUTE_ADAPTER, ROUTE_PROVIDER_ID,
};

/// Select the approved route for effective metadata.
pub fn select_approved_provider_route(
    routes: &[ApprovedRoute],
    metadata: &Metadata,
    requirement: Option<&ModelRequirement>,
) -> Result<ApprovedRoute, ProviderRouteError> {
    let explicit =
        requirement.is_some_and(|value| !value.provider.is_empty() && !value.model.is_empty());
    let candidates: Vec<&ApprovedRoute> = if explicit {
        routes.iter().collect()
    } else {
        routes
            .iter()
            .filter(|route| route.automatic_fallback != Some(true))
            .collect()
    };
    if !explicit && candidates.len() != 1 {
        return Err(ProviderRouteError {
            error_type: "provider_route_ambiguous",
            message: AMBIGUOUS_ROUTE,
        });
    }
    if let Some(requirement) = requirement {
        if requirement.provider != metadata.provider || requirement.model != metadata.model {
            return Err(ProviderRouteError {
                error_type: "provider_route_model_rejected",
                message: MODEL_MISMATCH,
            });
        }
        if let Some(variant) = &requirement.variant
            && metadata.variant.as_deref().unwrap_or("") != variant
        {
            return Err(ProviderRouteError {
                error_type: "provider_route_model_rejected",
                message: MODEL_MISMATCH,
            });
        }
    }
    candidates
        .into_iter()
        .find(|route| route.provider == metadata.provider && route.model == metadata.model)
        .cloned()
        .ok_or(ProviderRouteError {
            error_type: "provider_route_model_rejected",
            message: MODEL_UNAPPROVED,
        })
}

/// Attest the effective provider configuration and return the route plus endpoint.
pub fn attest_provider_route(
    routes: &[ApprovedRoute],
    metadata: &Metadata,
    requirement: Option<&ModelRequirement>,
    config: &Value,
) -> Result<Value, ProviderRouteError> {
    let route = select_approved_provider_route(routes, metadata, requirement)?;
    let config = config.as_object().ok_or(ProviderRouteError {
        error_type: "provider_route_adapter_rejected",
        message: ADAPTER_REJECTED,
    })?;
    if string_array_contains(config.get("disabled_providers"), &route.provider)
        || config
            .get("enabled_providers")
            .is_some_and(|value| !string_array_contains(Some(value), &route.provider))
    {
        return Err(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: PROVIDER_DISABLED,
        });
    }
    let provider = config
        .get("provider")
        .and_then(Value::as_object)
        .and_then(|providers| providers.get(&route.provider))
        .and_then(Value::as_object)
        .ok_or(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        })?;
    let models = provider
        .get("models")
        .and_then(Value::as_object)
        .ok_or(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        })?;
    let model = models
        .get(&route.model)
        .and_then(Value::as_object)
        .ok_or(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        })?;
    let model_provider = model.get("provider").and_then(Value::as_object);
    let npm = model_provider
        .and_then(|value| value.get("npm"))
        .filter(|value| !value.is_null())
        .or_else(|| provider.get("npm"))
        .and_then(Value::as_str);
    if npm != Some(route.adapter.as_str()) {
        return Err(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        });
    }
    if let Some(id) = model.get("id")
        && id.as_str() != Some(route.model.as_str())
    {
        return Err(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        });
    }
    if model_provider.is_some_and(|value| value.contains_key("api")) {
        return Err(ProviderRouteError {
            error_type: "provider_route_adapter_rejected",
            message: ADAPTER_REJECTED,
        });
    }
    let base_url = provider
        .get("options")
        .and_then(Value::as_object)
        .and_then(|options| options.get("baseURL"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut base = https_url(base_url).map_err(|error| ProviderRouteError {
        error_type: "provider_route_origin_rejected",
        message: error.message,
    })?;
    let base_path = base.path().trim_end_matches('/');
    let canonical_path = if base_path.is_empty() { "/" } else { base_path };
    let responses = route.adapter == RESPONSES_ROUTE_ADAPTER;
    if base.origin().ascii_serialization() != route.origin
        || (responses && route.base_path.is_none())
        || route
            .base_path
            .as_deref()
            .is_some_and(|path| path != canonical_path)
    {
        return Err(ProviderRouteError {
            error_type: "provider_route_origin_rejected",
            message: ORIGIN_REJECTED,
        });
    }
    let resource = if responses {
        "responses"
    } else {
        "chat/completions"
    };
    let endpoint_path = format!("{base_path}/{resource}");
    base.set_path(&endpoint_path);
    let mut result =
        serde_json::to_value(&route).map_err(|_| ProviderRouteError::invalid(INVALID_POLICY))?;
    if let Value::Object(result) = &mut result {
        result.insert("endpoint".into(), Value::String(base.to_string()));
        if let Some(limit) = model.get("limit") {
            result.insert("limit".into(), limit.clone());
        }
    }
    Ok(result)
}

fn string_array_contains(value: Option<&Value>, needle: &str) -> bool {
    value
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(needle)))
}

/// Verify the exact shape of the isolated worker configuration against the gateway.
pub fn verify_provider_route_worker_config(
    config: &Value,
    route: &ApprovedRoute,
    gateway: &Gateway,
) -> bool {
    let Some(config) = config.as_object() else {
        return false;
    };
    let worker_model = format!("{ROUTE_PROVIDER_ID}/{}", route.model);
    let Some(providers) = config.get("provider").and_then(Value::as_object) else {
        return false;
    };
    let Some(provider) = providers.get(ROUTE_PROVIDER_ID).and_then(Value::as_object) else {
        return false;
    };
    let Some(options) = provider.get("options").and_then(Value::as_object) else {
        return false;
    };
    let Some(models) = provider.get("models").and_then(Value::as_object) else {
        return false;
    };
    let Some(model) = models.get(&route.model).and_then(Value::as_object) else {
        return false;
    };
    let disabled_ok = match config.get("disabled_providers") {
        None => true,
        Some(value) => value.as_array().is_some_and(|items| {
            !items
                .iter()
                .any(|item| item.as_str() == Some(ROUTE_PROVIDER_ID))
        }),
    };
    config.get("model").and_then(Value::as_str) == Some(worker_model.as_str())
        && config.get("small_model").and_then(Value::as_str) == Some(worker_model.as_str())
        && config
            .get("enabled_providers")
            .and_then(Value::as_array)
            .is_some_and(|items| items.len() == 1 && items[0].as_str() == Some(ROUTE_PROVIDER_ID))
        && disabled_ok
        && config
            .get("plugin")
            .and_then(Value::as_array)
            .is_some_and(|items| items.is_empty())
        && config
            .get("mcp")
            .and_then(Value::as_object)
            .is_some_and(|value| value.is_empty())
        && provider.get("npm").and_then(Value::as_str) == Some(route.adapter.as_str())
        && providers.len() == 1
        && options.get("baseURL").and_then(Value::as_str) == Some(gateway.base_url.as_str())
        && options.get("apiKey").and_then(Value::as_str) == Some(gateway.token.as_str())
        && options.len() == 2
        && models.len() == 1
        && model
            .get("id")
            .is_none_or(|value| value.as_str() == Some(route.model.as_str()))
        && model.get("provider").is_none()
}
