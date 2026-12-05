use super::*;
use serde_json::{Value, json};

fn parse(routes: Value) -> ProviderRouteOutcome {
    handle(ProviderRouteRequest::Parse {
        raw: Some(Value::String(routes.to_string())),
    })
}

fn request(value: Value) -> ProviderRouteOutcome {
    handle(serde_json::from_value(value).unwrap())
}

fn approved(provider: &str, model: &str) -> ApprovedRoute {
    ApprovedRoute {
        provider: provider.into(),
        model: model.into(),
        adapter: ROUTE_ADAPTER.into(),
        origin: format!("https://{provider}.example"),
        base_path: None,
        api_key_env: None,
        api_key_profile: None,
        automatic_fallback: None,
        output_token_limit_field: None,
    }
}

#[test]
fn parsing_normalizes_the_origin_and_keeps_optional_fields() {
    let outcome = parse(json!([{
        "provider": "demo",
        "model": "review/v1",
        "adapter": ROUTE_ADAPTER,
        "origin": "https://PROVIDER.example:443/",
        "apiKeyEnv": "PROVIDER_TOKEN",
        "apiKeyProfile": "profile-a",
        "automaticFallback": true,
        "outputTokenLimitField": "max_tokens"
    }]));
    assert!(outcome.ok);
    let route = &outcome.routes.unwrap()[0];
    assert_eq!(route.origin, "https://provider.example");
    assert_eq!(route.api_key_env.as_deref(), Some("PROVIDER_TOKEN"));
    assert_eq!(route.api_key_profile.as_deref(), Some("profile-a"));
    assert_eq!(route.automatic_fallback, Some(true));
}

#[test]
fn malformed_and_duplicate_policies_are_refused() {
    for value in [
        json!(null),
        json!([]),
        json!([{"provider": "demo"}]),
        json!([{
            "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
            "origin": "http://provider.example"
        }]),
        json!([{
            "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
            "origin": "https://provider.example/v1"
        }]),
        json!([{
            "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
            "origin": "https://user:pass@provider.example"
        }]),
        json!([{
            "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
            "origin": "https://provider.example",
            "apiKeyProfile": "profile-a"
        }]),
        json!([{
            "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
            "origin": "https://provider.example",
            "automaticFallback": "yes"
        }]),
    ] {
        let outcome = parse(value);
        assert!(!outcome.ok);
        assert_eq!(outcome.error_type, Some("provider_route_policy_invalid"));
    }
    let duplicate = parse(json!([
        {"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://a.example"},
        {"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://b.example"}
    ]));
    assert_eq!(duplicate.error_type, Some("provider_route_policy_invalid"));
}

#[test]
fn fingerprint_is_order_independent_and_changes_with_the_policy() {
    let first = request(json!({
        "operation": "bind",
        "raw": serde_json::to_string(&json!([
            {"provider": "b", "model": "two", "adapter": ROUTE_ADAPTER, "origin": "https://b.example"},
            {"provider": "a", "model": "one", "adapter": ROUTE_ADAPTER, "origin": "https://a.example"}
        ])).unwrap()
    }));
    let second = request(json!({
        "operation": "bind",
        "raw": serde_json::to_string(&json!([
            {"provider": "a", "model": "one", "adapter": ROUTE_ADAPTER, "origin": "https://a.example"},
            {"provider": "b", "model": "two", "adapter": ROUTE_ADAPTER, "origin": "https://b.example"}
        ])).unwrap()
    }));
    let first = first.fingerprint.unwrap();
    assert_eq!(first, second.fingerprint.unwrap());
    assert_eq!(first.len(), 64);
    let changed = request(json!({
        "operation": "bind",
        "raw": serde_json::to_string(&json!([
            {"provider": "a", "model": "one", "adapter": ROUTE_ADAPTER, "origin": "https://a.example"},
            {"provider": "b", "model": "two", "adapter": ROUTE_ADAPTER, "origin": "https://other.example"}
        ])).unwrap(),
        "expected": first
    }));
    assert_eq!(changed.error_type, Some("provider_route_policy_changed"));
}

#[test]
fn selection_requires_an_explicit_requirement_for_fallbacks() {
    let routes = vec![
        approved("primary", "review"),
        ApprovedRoute {
            automatic_fallback: Some(true),
            ..approved("fallback", "review")
        },
    ];
    let outcome = request(json!({
        "operation": "select",
        "routes": routes,
        "metadata": {"provider": "primary", "model": "review"}
    }));
    assert!(outcome.ok);
    assert_eq!(outcome.route.unwrap()["provider"], "primary");
    let ambiguous = request(json!({
        "operation": "select",
        "routes": [
            {"provider": "a", "model": "one", "adapter": ROUTE_ADAPTER, "origin": "https://a.example"},
            {"provider": "b", "model": "two", "adapter": ROUTE_ADAPTER, "origin": "https://b.example"}
        ],
        "metadata": {"provider": "a", "model": "one"}
    }));
    assert_eq!(ambiguous.error_type, Some("provider_route_ambiguous"));
}

#[test]
fn attestation_builds_the_endpoint_and_rejects_substitution() {
    let routes = vec![approved("demo", "review")];
    let config = json!({
        "provider": {"demo": {
            "npm": ROUTE_ADAPTER,
            "options": {"baseURL": "https://demo.example/v1/"},
            "models": {"review": {"name": "Review", "limit": {"output": 8192}}}
        }}
    });
    let outcome = request(json!({
        "operation": "attest",
        "routes": routes,
        "metadata": {"provider": "demo", "model": "review"},
        "config": config
    }));
    assert!(outcome.ok);
    let route = outcome.route.unwrap();
    assert_eq!(
        route["endpoint"],
        "https://demo.example/v1/chat/completions"
    );
    assert_eq!(route["limit"]["output"], 8192);

    let substituted = json!({
        "provider": {"demo": {
            "npm": ROUTE_ADAPTER,
            "options": {"baseURL": "https://other.example/v1/"},
            "models": {"review": {"name": "Review"}}
        }}
    });
    let rejected = request(json!({
        "operation": "attest",
        "routes": routes,
        "metadata": {"provider": "demo", "model": "review"},
        "config": substituted
    }));
    assert_eq!(rejected.error_type, Some("provider_route_origin_rejected"));
}

#[test]
fn worker_verification_requires_the_exact_shape() {
    let route = approved("demo", "review");
    let gateway = Gateway {
        base_url: "http://127.0.0.1:49152/v1".into(),
        token: "fixture-token".into(),
    };
    let config = json!({
        "model": "bridge-verified-route/review",
        "small_model": "bridge-verified-route/review",
        "plugin": [],
        "mcp": {},
        "enabled_providers": [ROUTE_PROVIDER_ID],
        "provider": {"bridge-verified-route": {
            "npm": ROUTE_ADAPTER,
            "models": {"review": {"name": "review"}},
            "options": {"baseURL": gateway.base_url, "apiKey": gateway.token}
        }}
    });
    assert!(verify_provider_route_worker_config(
        &config, &route, &gateway
    ));
    let mut changed = config.clone();
    changed["provider"]["bridge-verified-route"]["options"]["headers"] = json!({"x": "y"});
    assert!(!verify_provider_route_worker_config(
        &changed, &route, &gateway
    ));
    let mut changed = config;
    changed["enabled_providers"] = json!([ROUTE_PROVIDER_ID, "another"]);
    assert!(!verify_provider_route_worker_config(
        &changed, &route, &gateway
    ));
}

fn policy_error(value: Value) -> &'static str {
    parse(value).error_type.expect("policy error")
}

#[test]
fn admission_rejects_every_malformed_field_and_origin_shape() {
    let base = json!({
        "provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER,
        "origin": "https://provider.example"
    });
    let entries = [
        json!([1]),
        json!([{}]),
        json!([{"model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "model": "review", "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER}]),
        json!([{"provider": "", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example"}]),
        json!([{"provider": "-demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "model": "-review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": "other", "origin": "https://provider.example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": ""}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "http://provider.example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://name:secret@provider.example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example/path"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example?x=1"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example#x"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example\\evil"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider example"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "apiKeyEnv": 1}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "apiKeyEnv": "bad"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "apiKeyEnv": "AB"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "apiKeyProfile": "profile"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "apiKeyEnv": "TOKEN", "apiKeyProfile": ""}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "automaticFallback": 1}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "outputTokenLimitField": "other"}]),
        json!([{"provider": "demo", "model": "review", "adapter": ROUTE_ADAPTER, "origin": "https://provider.example", "extra": true}]),
    ];
    for entry in entries {
        assert_eq!(policy_error(entry), "provider_route_policy_invalid");
    }
    assert!(parse(json!([base])).ok);
}

#[test]
fn bind_and_request_dispatch_cover_empty_and_error_paths() {
    let empty = request(json!({"operation": "bind"}));
    assert!(empty.ok);
    assert_eq!(empty.fingerprint.as_deref(), Some(""));
    assert_eq!(bind_provider_route_policy(&[]).unwrap(), "");
    let null = request(json!({"operation": "bind", "raw": null, "expected": "x"}));
    // serde maps an explicit JSON null to the same absent field as an omitted raw value.
    assert_eq!(null.error_type, Some("provider_route_policy_changed"));
    let malformed = request(json!({"operation": "bind", "raw": "[]"}));
    assert_eq!(malformed.error_type, Some("provider_route_policy_invalid"));
    let parse_none = handle(ProviderRouteRequest::Parse { raw: None });
    assert_eq!(parse_none.error_type, Some("provider_route_policy_invalid"));
    assert_eq!(
        parse_provider_routes(&json!(1)).unwrap_err().error_type,
        "provider_route_policy_invalid"
    );
    assert_eq!(
        parse_provider_routes(&json!("{")).unwrap_err().error_type,
        "provider_route_policy_invalid"
    );
}

#[test]
fn select_and_attest_cover_variant_and_configuration_errors() {
    let routes = vec![approved("demo", "review")];
    let matching = request(json!({
        "operation": "select", "routes": routes,
        "metadata": {"provider": "demo", "model": "review", "variant": "low"},
        "modelRequirement": {"provider": "demo", "model": "review", "variant": "low"}
    }));
    assert!(matching.ok);
    let variant = request(json!({
        "operation": "select", "routes": routes,
        "metadata": {"provider": "demo", "model": "review", "variant": "high"},
        "modelRequirement": {"provider": "demo", "model": "review", "variant": "low"}
    }));
    assert_eq!(variant.error_type, Some("provider_route_model_rejected"));
    let unapproved = request(json!({
        "operation": "select", "routes": routes,
        "metadata": {"provider": "other", "model": "review"}
    }));
    assert_eq!(unapproved.error_type, Some("provider_route_model_rejected"));

    let config = json!({
        "provider": {"demo": {
            "npm": ROUTE_ADAPTER,
            "options": {"baseURL": "https://demo.example"},
            "models": {"review": {"name": "review", "limit": {"output": 1}}}
        }}
    });
    let attested = request(json!({
        "operation": "attest", "routes": routes,
        "metadata": {"provider": "demo", "model": "review"}, "config": config
    }));
    assert!(attested.ok);
    assert_eq!(
        attested.route.unwrap()["endpoint"],
        "https://demo.example/chat/completions"
    );

    for (config, error) in [
        (json!(null), "provider_route_adapter_rejected"),
        (
            json!({"disabled_providers": ["demo"]}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"enabled_providers": ["other"]}),
            "provider_route_adapter_rejected",
        ),
        (json!({}), "provider_route_adapter_rejected"),
        (
            json!({"provider": {"demo": {}}}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"provider": {"demo": {"models": {}}}}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"provider": {"demo": {"npm": "other", "models": {"review": {}}}}}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"provider": {"demo": {"npm": ROUTE_ADAPTER, "models": {"review": {"id": "other"}}}}}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"provider": {"demo": {"npm": ROUTE_ADAPTER, "models": {"review": {"provider": {"api": "https://x"}}}}}}),
            "provider_route_adapter_rejected",
        ),
        (
            json!({"provider": {"demo": {"npm": ROUTE_ADAPTER, "models": {"review": {}}}}}),
            "provider_route_origin_rejected",
        ),
        (
            json!({"provider": {"demo": {"npm": ROUTE_ADAPTER, "options": {"baseURL": "https://other.example"}, "models": {"review": {}}}}}),
            "provider_route_origin_rejected",
        ),
    ] {
        let outcome = request(json!({
            "operation": "attest", "routes": routes,
            "metadata": {"provider": "demo", "model": "review"}, "config": config
        }));
        assert_eq!(outcome.error_type, Some(error));
    }
}

#[test]
fn worker_verification_rejects_every_missing_shape() {
    let route = approved("demo", "review");
    let gateway = Gateway {
        base_url: "http://127.0.0.1:49152/v1".into(),
        token: "token".into(),
    };
    let valid = json!({
        "model": "bridge-verified-route/review", "small_model": "bridge-verified-route/review",
        "plugin": [], "mcp": {}, "enabled_providers": [ROUTE_PROVIDER_ID],
        "provider": {"bridge-verified-route": {
            "npm": ROUTE_ADAPTER, "models": {"review": {"name": "review"}},
            "options": {"baseURL": gateway.base_url, "apiKey": gateway.token}
        }}
    });
    assert!(verify_provider_route_worker_config(
        &valid, &route, &gateway
    ));
    let mut allowed = valid.clone();
    allowed["disabled_providers"] = json!([]);
    assert!(verify_provider_route_worker_config(
        &allowed, &route, &gateway
    ));
    for changed in [
        json!(null),
        json!({}),
        json!({"provider": {}}),
        json!({"provider": {"bridge-verified-route": {}}}),
        json!({"provider": {"bridge-verified-route": {"options": {}}}}),
        json!({"provider": {"bridge-verified-route": {"options": {}, "models": {}}}}),
        json!({"provider": {"bridge-verified-route": {"options": {}, "models": {"review": {}}}}}),
    ] {
        assert!(!verify_provider_route_worker_config(
            &changed, &route, &gateway
        ));
    }
    for change in [
        "disabled",
        "enabled",
        "plugin",
        "mcp",
        "npm",
        "providers",
        "options",
        "models",
        "id",
        "provider",
        "small",
    ] {
        let mut config = valid.clone();
        match change {
            "disabled" => config["disabled_providers"] = json!([ROUTE_PROVIDER_ID]),
            "enabled" => config["enabled_providers"] = json!(["other"]),
            "plugin" => config["plugin"] = json!(["x"]),
            "mcp" => config["mcp"] = json!({"x": {}}),
            "npm" => config["provider"]["bridge-verified-route"]["npm"] = json!("other"),
            "providers" => config["provider"]["extra"] = json!({}),
            "options" => {
                config["provider"]["bridge-verified-route"]["options"]["headers"] = json!({})
            }
            "models" => config["provider"]["bridge-verified-route"]["models"]["extra"] = json!({}),
            "id" => {
                config["provider"]["bridge-verified-route"]["models"]["review"]["id"] =
                    json!("other")
            }
            "provider" => {
                config["provider"]["bridge-verified-route"]["models"]["review"]["provider"] =
                    json!({})
            }
            "small" => config["small_model"] = json!("other"),
            _ => unreachable!(),
        }
        assert!(
            !verify_provider_route_worker_config(&config, &route, &gateway),
            "{change}"
        );
    }
    let mut verified = valid.clone();
    verified["provider"]["bridge-verified-route"]["models"]["review"]["id"] = json!("review");
    assert!(verify_provider_route_worker_config(
        &verified, &route, &gateway
    ));
}

#[test]
fn request_dispatch_covers_verify_and_error_outcomes() {
    let route = approved("demo", "review");
    let gateway = json!({"baseURL": "http://127.0.0.1:49152/v1", "token": "token"});
    let config = json!({
        "model": "bridge-verified-route/review", "small_model": "bridge-verified-route/review",
        "plugin": [], "mcp": {}, "enabled_providers": [ROUTE_PROVIDER_ID],
        "provider": {"bridge-verified-route": {
            "npm": ROUTE_ADAPTER, "models": {"review": {"name": "review"}},
            "options": {"baseURL": "http://127.0.0.1:49152/v1", "apiKey": "token"}
        }}
    });
    let verified = request(
        json!({"operation": "verify", "config": config, "route": route, "gateway": gateway}),
    );
    assert_eq!(verified.verified, Some(true));
    let rejected = request(json!({
        "operation": "attest", "routes": [approved("demo", "review")],
        "metadata": {"provider": "demo", "model": "review"}, "config": null
    }));
    assert_eq!(rejected.error_type, Some("provider_route_adapter_rejected"));
}
