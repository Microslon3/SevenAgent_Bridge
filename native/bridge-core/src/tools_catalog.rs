//! Presentation rules for the live MCP tool catalogue.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogRequest {
    tools: Vec<Value>,
    rules: CatalogRules,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogRules {
    queue_only_fields: Vec<String>,
    rare_job_fields: Vec<String>,
    legacy_scope_fields: Vec<String>,
    field_descriptions: BTreeMap<String, String>,
    tool_field_descriptions: BTreeMap<String, BTreeMap<String, String>>,
    tool_descriptions: BTreeMap<String, String>,
    job_description: String,
    receipt_description: String,
}

/// Compact the advertised schemas and descriptions without changing which tools are listed.
pub fn advertise_tools(request: CatalogRequest) -> Vec<Value> {
    let CatalogRequest { mut tools, rules } = request;
    let mut hidden_pipeline_fields = rules.rare_job_fields.clone();
    hidden_pipeline_fields.push("continueWorktree".to_owned());

    for tool in &mut tools {
        let Some(tool) = tool.as_object_mut() else {
            continue;
        };
        let name = tool
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if tool
            .get("execution")
            .and_then(Value::as_object)
            .is_some_and(|execution| {
                execution.len() == 1
                    && execution
                        .get("taskSupport")
                        .and_then(Value::as_str)
                        .is_some_and(|support| support == "forbidden")
            })
        {
            tool.remove("execution");
        }

        if let Some(schema) = tool.get_mut("inputSchema") {
            match name.as_str() {
                "run_opencode_agent" | "enqueue_opencode_job" => {
                    hide_properties(schema, &rules.rare_job_fields);
                    if name == "run_opencode_agent" {
                        hide_properties(schema, &rules.queue_only_fields);
                    }
                }
                "run_opencode_parallel" | "validate_delegation_plan" => {
                    if let Some(items) = schema
                        .pointer_mut("/properties/jobs/items")
                        .filter(|value| truthy(value))
                    {
                        let required = items.get("required").filter(|value| truthy(value)).cloned();
                        *items = json!({"type": "object", "description": rules.job_description});
                        if let Some(required) = required {
                            items["required"] = required;
                        }
                    }
                }
                "create_multi_agent_pipeline" => {
                    if let Some(items) = schema.pointer_mut("/properties/jobs/items") {
                        hide_properties(items, &hidden_pipeline_fields);
                    }
                    for pointer in ["/properties/reviewerJob", "/properties/testerJob"] {
                        if let Some(job) = schema.pointer_mut(pointer) {
                            hide_property(job, "continueWorktree");
                        }
                    }
                }
                "integrate_opencode_worktree" | "integrate_opencode_worktrees" => {
                    if let Some(receipt) = schema
                        .pointer_mut("/properties/previewReceipt")
                        .filter(|value| truthy(value))
                    {
                        *receipt =
                            json!({"type": "object", "description": rules.receipt_description});
                    }
                }
                _ => {}
            }
            shorten_schema(schema, &rules, rules.tool_field_descriptions.get(&name));
        }
        if let Some(description) = rules.tool_descriptions.get(&name) {
            tool.insert("description".to_owned(), Value::String(description.clone()));
        }
    }

    tools
}

// The JS catalogue only tests truthiness at a few structural boundaries. Preserve
// those checks for boolean schemas and omit no more fields than the JS path.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn hide_properties(schema: &mut Value, fields: &[String]) {
    hide_where(schema, |field| fields.iter().any(|hidden| hidden == field));
}

fn hide_property(schema: &mut Value, property: &str) {
    hide_where(schema, |field| field == property);
}

fn hide_where(schema: &mut Value, hidden: impl Fn(&str) -> bool) {
    let Some(properties) = schema.get_mut("properties").filter(|value| truthy(value)) else {
        return;
    };
    if let Some(properties) = properties.as_object_mut() {
        properties.retain(|field, _| !hidden(field));
    }
    if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
        required.retain(|field| !field.as_str().is_some_and(&hidden));
    }
}

fn shorten_schema(
    schema: &mut Value,
    rules: &CatalogRules,
    tool_fields: Option<&BTreeMap<String, String>>,
) {
    match schema {
        Value::Object(object) => {
            object.remove("$schema");
            if let Some(properties) = object.get_mut("properties").and_then(Value::as_object_mut) {
                for (field, child) in properties {
                    if field == "scopeContract" {
                        hide_properties(child, &rules.legacy_scope_fields);
                        if let Some(modes) = child
                            .pointer_mut("/properties/mode/enum")
                            .and_then(Value::as_array_mut)
                        {
                            modes.retain(|mode| {
                                !matches!(mode.as_str(), Some("read-only" | "readonly"))
                            });
                        }
                    }
                    let summary = tool_fields
                        .and_then(|fields| fields.get(field))
                        .filter(|text| !text.is_empty())
                        .or_else(|| rules.field_descriptions.get(field))
                        .filter(|text| !text.is_empty());
                    if let (Some(summary), Some(description)) =
                        (summary, child.get_mut("description"))
                        && description.is_string()
                    {
                        *description = Value::String(summary.clone());
                    }
                }
            }
            for child in object.values_mut() {
                shorten_schema(child, rules, tool_fields);
            }
        }
        Value::Array(items) => {
            for item in items {
                shorten_schema(item, rules, tool_fields);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presentation_preserves_limits_and_keeps_future_descriptors() {
        let request = serde_json::from_value(json!({
            "tools": [{
                "name": "run_opencode_parallel", "execution": {"taskSupport": "forbidden"},
                "annotations": {"readOnlyHint": true},
                "inputSchema": {"$schema": "test", "properties": {"jobs": {
                    "type": "array", "minItems": 1, "maxItems": 25,
                    "items": {"required": ["task"], "properties": {"task": {"type": "string"}}}
                }}}
            }, {
                "name": "another-tool", "execution": {"taskSupport": "forbidden", "newField": true},
                "description": "retained", "_meta": {"fixture": {"value": 4}},
            }],
            "rules": {
                "queueOnlyFields": [], "rareJobFields": [], "legacyScopeFields": [],
                "fieldDescriptions": {}, "toolFieldDescriptions": {}, "toolDescriptions": {},
                "jobDescription": "Job summary", "receiptDescription": "Receipt summary"
            }
        }))
        .unwrap();

        let tools = advertise_tools(request);
        assert!(tools[0].get("execution").is_none());
        assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
        let schema = &tools[0]["inputSchema"];
        assert!(schema.get("$schema").is_none());
        assert_eq!(schema["properties"]["jobs"]["maxItems"], 25);
        assert_eq!(
            schema["properties"]["jobs"]["items"],
            json!({"type": "object", "required": ["task"], "description": "Job summary"})
        );
        assert_eq!(tools[1]["execution"]["newField"], true);
        assert_eq!(tools[1]["description"], "retained");
        assert_eq!(tools[1]["_meta"]["fixture"]["value"], 4);
    }
}
