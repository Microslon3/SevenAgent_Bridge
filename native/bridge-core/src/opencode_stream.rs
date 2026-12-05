//! OpenCode stdout event-stream state machine.
//!
//! Provider error classification, secret redaction and persistence stay in the
//! Node frontend. This module owns the line parser and the facts it produces:
//! final text, model evidence, tool outcomes, stream integrity, permission
//! denials and the metric events used by the existing usage aggregator.

use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRequest {
    pub stdout: String,
    #[serde(default = "default_max_chars")]
    pub max_assistant_response_chars: usize,
}

fn default_max_chars() -> usize {
    200_000
}

#[derive(Default)]
struct SessionState {
    last_event: String,
    message_id: String,
    parts: Vec<(String, String)>,
}

impl SessionState {
    fn set_part(&mut self, id: String, text: String) {
        if let Some((_, value)) = self.parts.iter_mut().find(|(key, _)| *key == id) {
            *value = text;
        } else {
            self.parts.push((id, text));
        }
    }

    fn text(&self) -> String {
        self.parts
            .iter()
            .map(|(_, value)| value.as_str())
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

struct ToolOutcome {
    tool: String,
    status: String,
}

/// Inspect one OpenCode stdout stream.
///
/// ```
/// use bridge_core::opencode_stream::{StreamRequest, inspect};
/// let request = StreamRequest {
///     stdout: "{\"type\":\"text\",\"sessionID\":\"s1\",\"part\":{\"type\":\"text\",\"id\":\"p1\",\"text\":\"done\",\"time\":{\"end\":1}}}".into(),
///     max_assistant_response_chars: 1000,
/// };
/// let facts = inspect(request);
/// assert_eq!(facts["finalText"], "done");
/// assert_eq!(facts["finalResponseDetected"], true);
/// ```
pub fn inspect(request: StreamRequest) -> Value {
    let mut sessions: HashMap<String, SessionState> = HashMap::new();
    let mut pending_tools: HashMap<String, usize> = HashMap::new();
    let mut metric_events: Vec<Value> = Vec::new();
    let mut tool_outcomes: Vec<ToolOutcome> = Vec::new();
    let mut runtime_models: Vec<Value> = Vec::new();
    let mut error_events: Vec<Value> = Vec::new();
    let mut invalid_lines: Vec<String> = Vec::new();
    let mut parsed_events = 0_u64;
    let mut invalid_count = 0_u64;
    let mut malformed_event_lines = 0_u64;
    let mut root_session_id = String::new();
    let mut permission_denied_count = 0_u64;
    let mut assistant_output_started = false;
    let mut stdout_error_detected = false;

    for line in request.stdout.split('\n') {
        let trimmed = line.trim().trim_end_matches('\r');
        if trimmed.is_empty() {
            continue;
        }
        let event: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(_) => {
                invalid_count += 1;
                malformed_event_lines += 1;
                invalid_lines.push(trimmed.to_owned());
                continue;
            }
        };
        parsed_events += 1;
        let Some(event_object) = event.as_object() else {
            malformed_event_lines += 1;
            continue;
        };
        let Some(event_type) = event_object.get("type").and_then(Value::as_str) else {
            malformed_event_lines += 1;
            continue;
        };
        let info = if event_type == "message.updated" {
            event_object
                .get("properties")
                .and_then(|value| value.get("info"))
                .or_else(|| event_object.get("info"))
                .or_else(|| event_object.get("data").and_then(|value| value.get("info")))
        } else if event_type == "assistant_message" {
            event_object
                .get("message")
                .or_else(|| event_object.get("data"))
        } else {
            None
        };
        let session_id = info
            .and_then(|value| value.get("sessionID"))
            .and_then(Value::as_str)
            .or_else(|| event_object.get("sessionID").and_then(Value::as_str))
            .or_else(|| {
                event_object
                    .get("part")
                    .and_then(|value| value.get("sessionID"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("")
            .to_owned();
        if root_session_id.is_empty()
            && matches!(event_type, "step_start" | "text" | "tool_use")
            && let Some(value) = event_object.get("sessionID").and_then(Value::as_str)
        {
            root_session_id = value.to_owned();
        }
        let output_part = event_object.get("part").or_else(|| {
            event_object
                .get("properties")
                .and_then(|value| value.get("part"))
        });
        if output_part.is_some_and(|part| {
            matches!(
                part.get("type").and_then(Value::as_str),
                Some("text" | "reasoning")
            ) && part
                .get("text")
                .or_else(|| event_object.get("text"))
                .or_else(|| event_object.get("delta"))
                .or_else(|| {
                    event_object
                        .get("properties")
                        .and_then(|value| value.get("delta"))
                })
                .is_some_and(|value| value.as_str().is_some_and(|text| !text.is_empty()))
        }) {
            assistant_output_started = true;
        }
        if info.is_some_and(|value| {
            value.get("role").and_then(Value::as_str) == Some("assistant")
                && (value
                    .get("text")
                    .is_some_and(|text| text.as_str().is_some_and(|text| !text.is_empty()))
                    || value.get("content").is_some_and(|content| {
                        content.as_str().is_some_and(|text| !text.is_empty())
                            || content.as_array().is_some_and(|items| !items.is_empty())
                    })
                    || number(value.get("tokens").and_then(|tokens| tokens.get("output"))) > 0.0
                    || number(
                        value
                            .get("tokens")
                            .and_then(|tokens| tokens.get("reasoning")),
                    ) > 0.0)
        }) {
            assistant_output_started = true;
        }
        let state = sessions.entry(session_id.clone()).or_default();
        if let Some(evidence) = model_evidence(&event, &session_id) {
            runtime_models.push(evidence);
        }
        if event_type == "error"
            || event_type == "session.error"
            || event_object.get("error").is_some()
            || event_object
                .get("data")
                .and_then(|value| value.get("error"))
                .is_some()
            || event_object
                .get("properties")
                .and_then(|value| value.get("error"))
                .is_some()
        {
            stdout_error_detected = true;
            error_events.push(event.clone());
            state.last_event = "error".into();
            continue;
        }
        if event_type == "step_finish"
            && let Some(part) = event_object.get("part")
            && part.get("tokens").is_some_and(Value::is_object)
        {
            let tokens = part.get("tokens").unwrap_or(&Value::Null);
            if ["input", "output", "reasoning", "read", "write", "cost"]
                .iter()
                .any(|key| {
                    let value = if matches!(*key, "read" | "write") {
                        tokens.get("cache").and_then(|cache| cache.get(*key))
                    } else {
                        tokens.get(*key)
                    };
                    value.is_some_and(|value| {
                        value
                            .as_object()
                            .is_some_and(|object| object.contains_key("toString"))
                    })
                })
                || part.get("cost").is_some_and(|value| {
                    value
                        .as_object()
                        .is_some_and(|object| object.contains_key("toString"))
                })
            {
                let root = root_session_id.is_empty() || session_id == root_session_id;
                metric_events.push(json!({
                    "kind": "step",
                    "session": session_id,
                    "root": root,
                    "counts": {
                        "inputCount": 0, "outputCount": 0, "reasoningCount": 0,
                        "cacheReadCount": 0, "cacheWriteCount": 0, "cost": 0
                    }
                }));
                invalid_count += 1;
                malformed_event_lines += 1;
                invalid_lines.push(trimmed.to_owned());
                continue;
            }
            let root = root_session_id.is_empty() || session_id == root_session_id;
            metric_events.push(json!({
                "kind": "step",
                "session": session_id,
                "root": root,
                "counts": {
                    "inputCount": number(part.get("tokens").and_then(|value| value.get("input"))),
                    "outputCount": number(part.get("tokens").and_then(|value| value.get("output"))),
                    "reasoningCount": number(part.get("tokens").and_then(|value| value.get("reasoning"))),
                    "cacheReadCount": number(part.get("tokens").and_then(|value| value.get("cache")).and_then(|value| value.get("read"))),
                    "cacheWriteCount": number(part.get("tokens").and_then(|value| value.get("cache")).and_then(|value| value.get("write"))),
                    "cost": number(part.get("cost")),
                }
            }));
            pending_tools.remove(&session_id);
            continue;
        }
        if event_type == "text"
            && event_object
                .get("part")
                .and_then(|part| part.get("type"))
                .and_then(Value::as_str)
                == Some("text")
        {
            state.last_event = "incomplete_text".into();
            let part = event_object.get("part").unwrap_or(&Value::Null);
            if !truthy(part.get("time").and_then(|value| value.get("end"))) {
                continue;
            }
            let text = part
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            if !text.is_empty() {
                let message_id = part
                    .get("messageID")
                    .and_then(Value::as_str)
                    .or_else(|| event_object.get("messageID").and_then(Value::as_str))
                    .map_or_else(|| format!("legacy-{parsed_events}"), str::to_owned);
                if message_id != state.message_id {
                    state.parts.clear();
                }
                state.message_id = message_id;
                let part_id = part
                    .get("id")
                    .and_then(Value::as_str)
                    .map_or_else(|| format!("part-{parsed_events}"), str::to_owned);
                state.set_part(part_id, text);
                state.last_event = "text".into();
            }
            continue;
        }
        if event_type == "tool_use" {
            state.last_event = "tool_use".into();
            let part = event_object.get("part").unwrap_or(&Value::Null);
            let tool_error = part
                .get("state")
                .and_then(|value| value.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if permission_denied(tool_error) {
                permission_denied_count += 1;
            }
            if tool_outcomes.len() < 50 {
                tool_outcomes.push(ToolOutcome {
                    tool: part
                        .get("tool")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned(),
                    status: part
                        .get("state")
                        .and_then(|value| value.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned(),
                });
            }
            let pending = pending_tools.get(&session_id).copied().unwrap_or(0);
            if pending < 25 {
                metric_events.push(json!({
                    "kind": "tool",
                    "session": session_id,
                    "tool": tool_metrics(part),
                }));
                pending_tools.insert(session_id.clone(), pending + 1);
            }
        }
    }

    let observed_session_ids: Vec<String> = {
        let mut seen = HashSet::new();
        runtime_models
            .iter()
            .filter_map(|value| value.get("sessionId").and_then(Value::as_str))
            .filter(|value| !value.is_empty() && seen.insert((*value).to_owned()))
            .map(str::to_owned)
            .collect()
    };
    if root_session_id.is_empty() && observed_session_ids.len() == 1 {
        root_session_id = observed_session_ids[0].clone();
    }
    let model_evidence_ambiguous = root_session_id.is_empty() && observed_session_ids.len() > 1;
    let root_models: Vec<&Value> = runtime_models
        .iter()
        .filter(|value| {
            root_session_id.is_empty()
                || value
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
                || value.get("sessionId").and_then(Value::as_str) == Some(root_session_id.as_str())
        })
        .collect();
    let mut identities = Vec::<Value>::new();
    let mut identity_keys = HashSet::new();
    for model in &root_models {
        let provider = model.get("provider").and_then(Value::as_str).unwrap_or("");
        let name = model.get("model").and_then(Value::as_str).unwrap_or("");
        let key = format!("{provider}\0{name}");
        if identity_keys.insert(key) {
            identities.push(json!({ "provider": provider, "model": name }));
        }
    }
    let runtime_model_evidence = identities.last().cloned();
    let final_state = sessions
        .get(&root_session_id)
        .filter(|state| !state.last_event.is_empty())
        .or_else(|| sessions.get(""));
    let final_text = final_state.map_or_else(String::new, SessionState::text);
    let final_response_detected =
        final_state.is_some_and(|state| state.last_event == "text" && !final_text.is_empty());
    let final_text_truncated = final_text.chars().count() > request.max_assistant_response_chars;
    let tool_outcomes: Vec<Value> = tool_outcomes
        .into_iter()
        .map(|item| json!({ "tool": item.tool, "status": item.status }))
        .collect();

    json!({
        "parsedEvents": parsed_events,
        "invalidLines": invalid_count,
        "malformedEventLines": malformed_event_lines,
        "invalidLineTexts": invalid_lines,
        "streamIntegrity": if malformed_event_lines > 0 { "malformed" } else { "valid" },
        "rootSessionId": root_session_id,
        "runtimeModels": identities,
        "runtimeObservedProvider": runtime_model_evidence.as_ref().and_then(|value| value.get("provider")).and_then(Value::as_str).unwrap_or(""),
        "runtimeObservedModel": runtime_model_evidence.as_ref().and_then(|value| value.get("model")).and_then(Value::as_str).unwrap_or(""),
        "runtimeModelConflict": identities.len() > 1,
        "modelEvidenceAmbiguous": model_evidence_ambiguous,
        "assistantOutputStarted": assistant_output_started,
        "finalText": final_text,
        "finalTextTruncated": final_text_truncated,
        "finalResponseDetected": final_response_detected,
        "permissionDeniedCount": permission_denied_count,
        "toolOutcomes": tool_outcomes,
        "stdoutErrorDetected": stdout_error_detected,
        "errorEvents": error_events,
        "metricEvents": metric_events,
    })
}

fn model_evidence(event: &Value, session_id: &str) -> Option<Value> {
    let event_type = event.get("type").and_then(Value::as_str)?;
    let authoritative = if event_type == "message.updated" {
        event
            .get("properties")
            .and_then(|value| value.get("info"))
            .or_else(|| event.get("info"))
            .or_else(|| event.get("data").and_then(|value| value.get("info")))
    } else if event_type == "assistant_message" {
        event.get("message").or_else(|| event.get("data"))
    } else {
        None
    }?;
    if authoritative.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let provider = authoritative
        .get("providerID")
        .or_else(|| authoritative.get("providerId"))
        .or_else(|| authoritative.get("provider_id"))
        .and_then(Value::as_str)?;
    let model = authoritative
        .get("modelID")
        .or_else(|| authoritative.get("modelId"))
        .or_else(|| authoritative.get("model_id"))
        .and_then(Value::as_str)?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some(json!({
        "provider": provider.chars().take(120).collect::<String>(),
        "model": model.chars().take(240).collect::<String>(),
        "sessionId": session_id,
    }))
}

fn number(value: Option<&Value>) -> f64 {
    value
        .and_then(|value| match value {
            Value::Bool(value) => Some(f64::from(u8::from(*value))),
            _ => value
                .as_f64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok())),
        })
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(0.0)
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

fn permission_denied(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("auto-rejecting")
        || (lower.contains("permission") && (lower.contains("denied") || lower.contains("reject")))
        || ((lower.contains("denied") || lower.contains("reject")) && lower.contains("permission"))
}

fn tool_metrics(part: &Value) -> Value {
    let input = part
        .get("state")
        .and_then(|value| value.get("input"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut target_key = "";
    for key in [
        "pattern",
        "command",
        "filePath",
        "path",
        "url",
        "query",
        "description",
    ] {
        if input
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        {
            target_key = key;
            break;
        }
    }
    let target = if target_key.is_empty() {
        String::new()
    } else {
        let value = input.get(target_key).and_then(Value::as_str).unwrap_or("");
        let prefix = if matches!(target_key, "filePath" | "path") {
            String::new()
        } else {
            format!("{target_key}: ")
        };
        let mut label = format!("{prefix}{value}");
        if target_key == "pattern"
            && input
                .get("path")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
        {
            label.push_str(&format!(
                " in {}",
                input.get("path").and_then(Value::as_str).unwrap_or("")
            ));
        }
        label
    };
    let output = part
        .get("state")
        .and_then(|value| value.get("output"))
        .or_else(|| part.get("state").and_then(|value| value.get("error")))
        .map(value_text)
        .unwrap_or_default();
    json!({
        "tool": part.get("tool").and_then(Value::as_str).unwrap_or("unknown").chars().take(40).collect::<String>(),
        "target": target,
        "outputChars": output.encode_utf16().count(),
    })
}

fn value_text(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Read a nested string member.
pub fn nested_string<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    current.as_str()
}

/// Read a nested object member.
pub fn nested_object<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Map<String, Value>> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    current.as_object()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(value: Value) -> String {
        value.to_string()
    }

    #[test]
    fn final_text_model_evidence_and_tool_outcomes_are_collected() {
        let stdout = [
            line(json!({ "type": "tool_use", "sessionID": "s1", "part": { "tool": "read", "state": { "status": "completed", "input": { "filePath": "src/a" }, "output": "text" } } })),
            line(json!({ "type": "text", "sessionID": "s1", "part": { "type": "text", "id": "p1", "text": "draft", "time": { "end": 1 } } })),
            line(json!({ "type": "text", "sessionID": "s1", "part": { "type": "text", "id": "p1", "text": "final", "time": { "end": 1 } } })),
            line(json!({ "type": "message.updated", "properties": { "info": { "role": "assistant", "sessionID": "s1", "providerID": "demo", "modelID": "review" } } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout,
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["finalText"], "final");
        assert_eq!(facts["finalResponseDetected"], true);
        assert_eq!(facts["rootSessionId"], "s1");
        assert_eq!(facts["runtimeObservedProvider"], "demo");
        assert_eq!(facts["runtimeObservedModel"], "review");
        assert_eq!(facts["toolOutcomes"][0]["tool"], "read");
        assert_eq!(facts["metricEvents"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn malformed_lines_permissions_and_truncation_are_reported() {
        let stdout = [
            "not json".to_owned(),
            line(json!({ "type": "tool_use", "sessionID": "s1", "part": { "tool": "bash", "state": { "status": "error", "error": "permission denied by policy" } } })),
            line(json!({ "type": "text", "sessionID": "s1", "part": { "type": "text", "id": "p", "text": "abcdef", "time": { "end": 1 } } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout,
            max_assistant_response_chars: 3,
        });
        assert_eq!(facts["invalidLines"], 1);
        assert_eq!(facts["streamIntegrity"], "malformed");
        assert_eq!(facts["permissionDeniedCount"], 1);
        assert_eq!(facts["finalTextTruncated"], true);
    }

    #[test]
    fn error_events_and_missing_root_session_are_reported() {
        let stdout = [
            line(json!({ "type": "error", "error": { "name": "APIError" } })),
            line(json!({ "type": "message.updated", "properties": { "info": { "role": "assistant", "sessionID": "a", "providerID": "p", "modelID": "m" } } })),
            line(json!({ "type": "message.updated", "properties": { "info": { "role": "assistant", "sessionID": "b", "providerID": "p", "modelID": "m" } } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout,
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["stdoutErrorDetected"], true);
        assert_eq!(facts["errorEvents"].as_array().unwrap().len(), 1);
        assert_eq!(facts["modelEvidenceAmbiguous"], true);
        assert_eq!(facts["runtimeModelConflict"], false);
    }

    #[test]
    fn parsing_edges_cover_malformed_events_and_text_lifecycle() {
        let stdout = [
            "".to_owned(),
            "[]".to_owned(),
            "1".to_owned(),
            "{}".to_owned(),
            line(json!({ "type": 1 })),
            line(json!({ "type": "assistant_message", "data": { "role": "assistant", "sessionID": "s", "providerId": "p", "modelId": "m", "content": ["text"] } })),
            line(json!({ "type": "text", "part": { "type": "text", "sessionID": "s", "text": "incomplete" } })),
            line(json!({ "type": "text", "sessionID": "s", "part": { "type": "text", "id": "p1", "messageID": "m1", "text": "one", "time": { "end": 1 } } })),
            line(json!({ "type": "text", "sessionID": "s", "part": { "type": "text", "id": "p2", "messageID": "m2", "text": "two", "time": { "end": 1 } } })),
            line(json!({ "type": "tool_use", "sessionID": "s", "part": { "state": {} } })),
            line(json!({ "type": "step_finish", "sessionID": "s", "part": { "tokens": { "input": "2", "cache": {} } } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout,
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["malformedEventLines"], 4);
        assert_eq!(facts["parsedEvents"], 10);
        assert_eq!(facts["finalText"], "two");
        assert_eq!(facts["assistantOutputStarted"], true);
        assert_eq!(facts["runtimeObservedProvider"], "p");
        assert_eq!(facts["toolOutcomes"][0]["tool"], "unknown");
        assert_eq!(facts["metricEvents"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn observed_model_session_selects_root_and_conflicts() {
        let stdout = [
            line(json!({ "type": "assistant_message", "message": { "role": "assistant", "sessionID": "only", "providerID": "p", "modelID": "m" } })),
            line(json!({ "type": "text", "sessionID": "only", "part": { "type": "text", "id": "p", "text": "ok", "time": { "end": 1 } } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout,
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["rootSessionId"], "only");
        assert_eq!(facts["runtimeObservedProvider"], "p");
        assert_eq!(facts["finalText"], "ok");
        let conflict = [
            line(json!({ "type": "assistant_message", "message": { "role": "assistant", "sessionID": "a", "providerID": "p", "modelID": "m" } })),
            line(json!({ "type": "assistant_message", "message": { "role": "assistant", "sessionID": "b", "providerID": "q", "modelID": "n" } })),
        ].join("\n");
        let facts = inspect(StreamRequest {
            stdout: conflict,
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["modelEvidenceAmbiguous"], true);
        assert_eq!(facts["runtimeModelConflict"], true);
    }

    #[test]
    fn helper_edges_cover_numbers_truthiness_permissions_and_tool_inputs() {
        assert_eq!(number(Some(&json!("2.5"))), 2.5);
        assert_eq!(number(Some(&json!(-1))), 0.0);
        assert_eq!(number(None), 0.0);
        assert!(truthy(Some(&json!(true))));
        assert!(truthy(Some(&json!("x"))));
        assert!(!truthy(Some(&json!(""))));
        assert!(!truthy(Some(&json!(0))));
        assert!(truthy(Some(&json!([1]))));
        assert!(permission_denied("Permission denied"));
        assert!(permission_denied("auto-rejecting"));
        assert!(!permission_denied("allowed"));
        let tool = tool_metrics(&json!({
            "tool": "grep",
            "state": { "input": { "pattern": "needle", "path": "src" }, "output": "result" }
        }));
        assert_eq!(tool["target"], "pattern: needle in src");
        assert_eq!(tool["outputChars"], 6);
        let tool = tool_metrics(&json!({ "state": { "error": "boom" } }));
        assert_eq!(tool["tool"], "unknown");
        assert_eq!(tool["outputChars"], 4);
        assert_eq!(value_text(&json!(null)), "");
        assert_eq!(value_text(&json!({"a":1})), "{\"a\":1}");
        assert_eq!(
            nested_string(&json!({"a":{"b":"c"}}), &["a", "b"]),
            Some("c")
        );
        assert!(nested_string(&json!({}), &["a"]).is_none());
        assert!(nested_object(&json!({"a":{"b":1}}), &["a"]).is_some());
        let request: StreamRequest = serde_json::from_value(json!({ "stdout": "" })).unwrap();
        assert_eq!(request.max_assistant_response_chars, 200_000);
        assert_eq!(number(Some(&json!(true))), 1.0);
        assert_eq!(number(Some(&json!(false))), 0.0);
        assert!(truthy(Some(&json!({"a":1}))));
        assert!(model_evidence(&json!({}), "").is_none());
        assert!(model_evidence(&json!({"type":"text"}), "").is_none());
        assert!(model_evidence(&json!({"type":"message.updated","info":{"role":"user","providerID":"p","modelID":"m"}}), "").is_none());
        assert!(model_evidence(&json!({"type":"message.updated","info":{"role":"assistant","providerID":"","modelID":"m"}}), "").is_none());
    }

    #[test]
    fn edge_matrix_covers_invalid_numbers_tool_caps_and_fallbacks() {
        let mut lines = vec![
            line(
                json!({ "type": "step_finish", "sessionID": "s", "part": { "tokens": { "input": { "toString": 3 } } } }),
            ),
            line(json!({ "type": "step_finish", "sessionID": "s" })),
            line(
                json!({ "type": "text", "sessionID": "s", "part": { "type": "text", "text": "incomplete" } }),
            ),
            line(
                json!({ "type": "text", "sessionID": "s", "part": { "type": "text", "text": "fallback", "time": { "end": 1 } } }),
            ),
            line(
                json!({ "type": "text", "sessionID": "s", "part": { "type": "reasoning", "text": "reason" } }),
            ),
            line(json!({ "type": "tool_use", "sessionID": "s" })),
            line(json!({ "type": "error", "data": { "error": "boom" } })),
            line(
                json!({ "type": "message.updated", "data": { "info": { "role": "assistant", "providerID": "p", "modelID": "m" } } }),
            ),
            line(
                json!({ "type": "assistant_message", "message": { "role": "assistant", "provider_id": "q", "model_id": "n" } }),
            ),
        ];
        for _ in 0..60 {
            lines.push(line(json!({ "type": "tool_use", "sessionID": "s", "part": { "tool": "read", "state": { "status": "completed", "output": "x" } } })));
        }
        let facts = inspect(StreamRequest {
            stdout: lines.join("\n"),
            max_assistant_response_chars: 100,
        });
        assert_eq!(facts["invalidLines"], 1);
        assert_eq!(facts["toolOutcomes"].as_array().unwrap().len(), 50);
        assert_eq!(
            facts["metricEvents"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|event| event["kind"] == "tool")
                .count(),
            25
        );
        assert_eq!(facts["finalText"], "fallback");
        assert_eq!(facts["runtimeObservedProvider"], "q");
        assert_eq!(facts["permissionDeniedCount"], 0);
    }
}
