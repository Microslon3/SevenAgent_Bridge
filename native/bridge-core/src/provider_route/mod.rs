//! Admission and attestation for operator-approved provider routes.
//!
//! The policy is a security boundary: a routed worker may only talk to the exact
//! provider, model, adapter and HTTPS origin an operator approved. The functions in
//! this module are pure; network transport and credential lookup stay in the Node
//! frontend.

use serde::{Deserialize, Serialize};
use serde_json::Value;

mod attest;
mod policy;
#[cfg(test)]
mod tests;

pub use attest::{
    attest_provider_route, select_approved_provider_route, verify_provider_route_worker_config,
};
pub use policy::{bind_provider_route_policy, parse_provider_routes};

/// Approved OpenAI-compatible adapter identifier.
pub const ROUTE_ADAPTER: &str = "@ai-sdk/openai-compatible";
/// Approved OpenAI Responses adapter identifier.
pub const RESPONSES_ROUTE_ADAPTER: &str = "@ai-sdk/openai";
/// Local worker provider identifier; never a valid operator route provider.
pub const ROUTE_PROVIDER_ID: &str = "bridge-verified-route";

const INVALID_POLICY: &str =
    "CODEX_OPENCODE_PROVIDER_ROUTES must contain a nonempty JSON array of approved routes.";
const INVALID_ENTRY: &str =
    "Each approved route requires an exact provider, model, supported adapter and HTTPS origin.";
const DUPLICATE_ORIGIN: &str = "Each provider/model needs a single HTTPS origin without a path.";
const INVALID_BASE_PATH: &str =
    "A configured base path must be canonical, and Responses routes require one.";
const EXPLICIT_HTTPS: &str = "The provider address must be an explicit HTTPS URL.";
const SECURE_HTTPS: &str = "The provider address must use HTTPS without embedded credentials.";
const POLICY_CHANGED: &str =
    "Queue worker route policy differs from the policy bound when the job was queued.";
const AMBIGUOUS_ROUTE: &str = "Select an exact scopeContract.modelRequirement when there is no unique primary provider route.";
const MODEL_MISMATCH: &str =
    "The effective provider, model or variant does not match the requested route.";
const MODEL_UNAPPROVED: &str = "The effective provider/model has no approved route.";
const PROVIDER_DISABLED: &str = "The approved provider is disabled in the effective configuration.";
const ADAPTER_REJECTED: &str =
    "The effective adapter and model must match the approved OpenAI route.";
const ORIGIN_REJECTED: &str =
    "The effective HTTPS origin or base path differs from the approved route.";

/// One normalized operator-approved route.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedRoute {
    /// Provider identifier from the policy.
    pub provider: String,
    /// Wire model identifier from the policy.
    pub model: String,
    /// Exact adapter package.
    pub adapter: String,
    /// Normalized HTTPS origin, without a path, query or fragment.
    pub origin: String,
    /// Exact provider base path, required for Responses routes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_path: Option<String>,
    /// Environment variable that holds the bearer credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Sanitized OpenCode profile bound to the credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_profile: Option<String>,
    /// Whether the route is an automatic fallback rather than a primary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automatic_fallback: Option<bool>,
    /// Request field that carries the output-token limit on this route.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_token_limit_field: Option<String>,
}

/// Effective model metadata reported by OpenCode.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub variant: Option<String>,
}

/// A job's explicit provider/model requirement.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelRequirement {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub variant: Option<String>,
}

/// The local gateway identity a worker config must pin.
#[derive(Clone, Debug, Deserialize)]
pub struct Gateway {
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub token: String,
}

/// A native policy request from the Node frontend.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderRouteRequest {
    /// Parse and normalize a raw policy value.
    Parse {
        #[serde(default)]
        raw: Option<Value>,
    },
    /// Parse, normalize and fingerprint a policy.
    Bind {
        #[serde(default)]
        raw: Option<Value>,
        #[serde(default)]
        expected: String,
    },
    /// Select one approved route for effective metadata.
    Select {
        routes: Vec<ApprovedRoute>,
        metadata: Metadata,
        #[serde(default)]
        model_requirement: Option<ModelRequirement>,
    },
    /// Attest the effective provider configuration for one route.
    Attest {
        routes: Vec<ApprovedRoute>,
        metadata: Metadata,
        #[serde(default)]
        model_requirement: Option<ModelRequirement>,
        config: Value,
    },
    /// Verify the final isolated worker configuration against the gateway.
    Verify {
        config: Value,
        route: ApprovedRoute,
        gateway: Gateway,
    },
}

/// A successful or refused policy result.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRouteOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<ApprovedRoute>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

impl ProviderRouteOutcome {
    fn ok() -> Self {
        Self {
            ok: true,
            routes: None,
            fingerprint: None,
            route: None,
            verified: None,
            error_type: None,
            error: None,
        }
    }

    fn refused(error_type: &'static str, error: &'static str) -> Self {
        Self {
            ok: false,
            routes: None,
            fingerprint: None,
            route: None,
            verified: None,
            error_type: Some(error_type),
            error: Some(error),
        }
    }
}

/// A typed policy refusal. Messages are static and safe to surface.
#[derive(Debug)]
pub struct ProviderRouteError {
    /// Stable machine-readable error code.
    pub error_type: &'static str,
    /// Static human-readable explanation.
    pub message: &'static str,
}

impl ProviderRouteError {
    fn invalid(message: &'static str) -> Self {
        Self {
            error_type: "provider_route_policy_invalid",
            message,
        }
    }

    fn changed() -> Self {
        Self {
            error_type: "provider_route_policy_changed",
            message: POLICY_CHANGED,
        }
    }
}

impl From<ProviderRouteError> for ProviderRouteOutcome {
    fn from(error: ProviderRouteError) -> Self {
        Self::refused(error.error_type, error.message)
    }
}

/// Apply one provider-route request.
///
/// The function never includes untrusted route values in a refusal message, so a
/// credential-bearing origin cannot be reflected into logs or MCP errors.
///
/// ```
/// use bridge_core::provider_route::{ProviderRouteRequest, handle};
/// let request: ProviderRouteRequest = serde_json::from_value(serde_json::json!({
///     "operation": "parse",
///     "raw": "[{\"provider\":\"demo\",\"model\":\"review\",\"adapter\":\"@ai-sdk/openai-compatible\",\"origin\":\"https://PROVIDER.example:443/\"}]"
/// })).unwrap();
/// let outcome = serde_json::to_value(handle(request)).unwrap();
/// assert_eq!(outcome["ok"], true);
/// assert_eq!(outcome["routes"][0]["origin"], "https://provider.example");
/// ```
pub fn handle(request: ProviderRouteRequest) -> ProviderRouteOutcome {
    match request {
        ProviderRouteRequest::Parse { raw } => {
            let Some(raw) = raw else {
                return ProviderRouteError::invalid(INVALID_POLICY).into();
            };
            match parse_provider_routes(&raw) {
                Ok(routes) => {
                    let mut outcome = ProviderRouteOutcome::ok();
                    outcome.routes = Some(routes);
                    outcome
                }
                Err(error) => error.into(),
            }
        }
        ProviderRouteRequest::Bind { raw, expected } => {
            let routes = match raw {
                None => Ok(Vec::new()),
                Some(raw) => parse_provider_routes(&raw),
            };
            match routes
                .and_then(|routes| bind_provider_route_policy(&routes).map(|value| (routes, value)))
            {
                Ok((_, fingerprint)) if expected.is_empty() || expected == fingerprint => {
                    let mut outcome = ProviderRouteOutcome::ok();
                    outcome.fingerprint = Some(fingerprint);
                    outcome
                }
                Ok(_) => ProviderRouteError::changed().into(),
                Err(error) => error.into(),
            }
        }
        ProviderRouteRequest::Select {
            routes,
            metadata,
            model_requirement,
        } => match select_approved_provider_route(&routes, &metadata, model_requirement.as_ref()) {
            Ok(route) => {
                let mut outcome = ProviderRouteOutcome::ok();
                outcome.route = serde_json::to_value(&route).ok();
                outcome
            }
            Err(error) => error.into(),
        },
        ProviderRouteRequest::Attest {
            routes,
            metadata,
            model_requirement,
            config,
        } => match attest_provider_route(&routes, &metadata, model_requirement.as_ref(), &config) {
            Ok(route) => {
                let mut outcome = ProviderRouteOutcome::ok();
                outcome.route = Some(route);
                outcome
            }
            Err(error) => error.into(),
        },
        ProviderRouteRequest::Verify {
            config,
            route,
            gateway,
        } => {
            let mut outcome = ProviderRouteOutcome::ok();
            outcome.verified = Some(verify_provider_route_worker_config(
                &config, &route, &gateway,
            ));
            outcome
        }
    }
}
