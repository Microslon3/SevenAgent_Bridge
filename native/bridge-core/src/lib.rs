//! Deterministic calculations shared by Bridge frontends.

#![forbid(unsafe_code)]

pub mod direct_run_audit;
pub mod git_patch;
pub mod opencode_stream;
pub mod path_scope;
pub mod pipeline_store;
pub mod provider_route;
pub mod queue_heartbeat;
mod queue_lease_sql;
pub mod queue_ownership;
pub mod queue_recovery;
mod queue_recovery_pipeline;
pub mod queue_requeue;
pub mod queue_retry;
mod queue_transaction;
pub mod scope_contract;
pub mod state_crypto;
mod state_database;
pub mod state_prune;
pub mod state_schema;
#[cfg(test)]
mod test_paths;
pub mod tools_catalog;
pub mod validation_command;
mod validation_git_args;
pub mod worktree_files;
pub mod worktree_policy;
pub mod worktree_registry;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// One normalized OpenCode event. Bridge applies its existing coercion and redaction rules
/// at the boundary, before sending telemetry to the native process.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MetricEvent {
    Step {
        session: String,
        root: bool,
        counts: Counts,
    },
    Tool {
        session: String,
        tool: Tool,
    },
}

/// Token counts and cost reported by a single OpenCode step.
#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    input_count: f64,
    output_count: f64,
    reasoning_count: f64,
    cache_read_count: f64,
    cache_write_count: f64,
    cost: f64,
}

impl Counts {
    fn add(&mut self, step: Self) {
        self.input_count += step.input_count;
        self.output_count += step.output_count;
        self.reasoning_count += step.reasoning_count;
        self.cache_read_count += step.cache_read_count;
        self.cache_write_count += step.cache_write_count;
        self.cost += step.cost;
    }

    fn context(self) -> f64 {
        self.input_count + self.cache_read_count + self.cache_write_count
    }

    fn valid(self) -> bool {
        [
            self.input_count,
            self.output_count,
            self.reasoning_count,
            self.cache_read_count,
            self.cache_write_count,
            self.cost,
        ]
        .into_iter()
        .all(|value| value.is_finite() && value >= 0.0)
    }
}

/// A tool label and the length of its result in JavaScript UTF-16 code units.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    tool: String,
    target: String,
    output_chars: u32,
}

#[derive(Default)]
struct Session {
    pending: Vec<Tool>,
    steps: Vec<Step>,
}

struct Step {
    context: f64,
    output: f64,
    tools: Vec<Tool>,
}

/// Aggregate usage and the three tools with the highest estimated input re-read.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeMetrics {
    usage: Usage,
    heavy_tool_calls: Vec<HeavyToolCall>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    steps: usize,
    root_steps: usize,
    #[serde(flatten)]
    counts: Counts,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HeavyToolCall {
    tool: String,
    target: String,
    added_context_count: f64,
    later_steps: usize,
    reread_input_count: f64,
}

/// Sum usage across sessions and attribute context growth to tools within each session.
///
/// Returns `None` if normalized counts or a calculated result cannot be represented as finite
/// JSON numbers. Sessions are visited in order of their first metrics event, and ties keep
/// their encounter order.
///
/// ```
/// use bridge_core::{MetricEvent, open_code_metrics};
/// let events: Vec<MetricEvent> = serde_json::from_str("[]").unwrap();
/// let result = serde_json::to_value(open_code_metrics(events)).unwrap();
/// assert_eq!(result["usage"]["steps"], 0);
/// assert_eq!(result["heavyToolCalls"], serde_json::json!([]));
/// ```
pub fn open_code_metrics(events: Vec<MetricEvent>) -> Option<OpenCodeMetrics> {
    let mut session_indices = HashMap::new();
    let mut sessions = Vec::<Session>::new();
    let mut usage = Usage::default();

    for event in events {
        let session_id = match &event {
            MetricEvent::Step { session, .. } | MetricEvent::Tool { session, .. } => session,
        };
        let index = *session_indices
            .entry(session_id.clone())
            .or_insert_with(|| {
                sessions.push(Session::default());
                sessions.len() - 1
            });
        let session = &mut sessions[index];
        match event {
            MetricEvent::Step { root, counts, .. } => {
                let context = counts.context();
                if !counts.valid() || !context.is_finite() {
                    return None;
                }
                usage.steps += 1;
                usage.root_steps += usize::from(root);
                usage.counts.add(counts);
                session.steps.push(Step {
                    context,
                    output: counts.output_count,
                    tools: std::mem::take(&mut session.pending),
                });
            }
            MetricEvent::Tool { tool, .. } => {
                if session.pending.len() < 25 {
                    session.pending.push(tool);
                }
            }
        }
    }

    if !usage.counts.valid() {
        return None;
    }
    Some(OpenCodeMetrics {
        usage,
        heavy_tool_calls: rank_tool_calls(sessions)?,
    })
}

fn rank_tool_calls(sessions: Vec<Session>) -> Option<Vec<HeavyToolCall>> {
    let mut calls = Vec::new();
    for session in sessions {
        let steps_before_final = session.steps.len().saturating_sub(1);
        let mut steps = session.steps.into_iter().peekable();
        for index in 0..steps_before_final {
            let step = steps.next()?;
            let next = steps.peek()?;
            let growth = (next.context - step.context - step.output).max(0.0);
            if growth == 0.0 || step.tools.is_empty() {
                continue;
            }

            let result_chars: u64 = step
                .tools
                .iter()
                .map(|tool| u64::from(tool.output_chars))
                .sum();
            let later_steps = steps_before_final - index;
            let equal_share = 1.0 / step.tools.len() as f64;
            for tool in step.tools {
                let share = if result_chars == 0 {
                    equal_share
                } else {
                    f64::from(tool.output_chars) / result_chars as f64
                };
                let added = (growth * share).round();
                if added == 0.0 {
                    continue;
                }
                let reread = added * later_steps as f64;
                if !reread.is_finite() {
                    return None;
                }
                calls.push(HeavyToolCall {
                    tool: tool.tool,
                    target: tool.target,
                    added_context_count: added,
                    later_steps,
                    reread_input_count: reread,
                });
            }
        }
    }
    calls.sort_by(|left, right| right.reread_input_count.total_cmp(&left.reread_input_count));
    calls.truncate(3);
    Some(calls)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(session: &str, input_count: f64) -> MetricEvent {
        MetricEvent::Step {
            session: session.into(),
            root: session == "root",
            counts: Counts {
                input_count,
                ..Counts::default()
            },
        }
    }

    fn tool(session: &str, target: &str) -> MetricEvent {
        MetricEvent::Tool {
            session: session.into(),
            tool: Tool {
                tool: "read".into(),
                target: target.into(),
                output_chars: 0,
            },
        }
    }

    #[test]
    fn zero_length_results_split_growth_and_ties_keep_session_order() {
        let metrics = open_code_metrics(vec![
            tool("child", "first"),
            tool("root", "second"),
            tool("root", "third"),
            step("root", 10.0),
            step("child", 20.0),
            step("root", 17.0),
            step("child", 24.0),
        ])
        .unwrap();

        assert_eq!(metrics.usage.steps, 4);
        assert_eq!(metrics.usage.root_steps, 2);
        assert_eq!(metrics.usage.counts.input_count, 71.0);
        let ranked = metrics.heavy_tool_calls;
        assert_eq!(
            ranked
                .iter()
                .map(|call| call.target.as_str())
                .collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        assert!(ranked.iter().all(|call| call.reread_input_count == 4.0));
    }

    #[test]
    fn only_twenty_five_pending_tools_are_used_and_invalid_totals_are_rejected() {
        let events = (0..26)
            .map(|index| tool("root", &index.to_string()))
            .chain([step("root", 0.0), step("root", 25.0)])
            .collect();
        let metrics = open_code_metrics(events).unwrap();
        assert_eq!(metrics.heavy_tool_calls[0].added_context_count, 1.0);
        assert_eq!(metrics.heavy_tool_calls[2].target, "2");
        assert!(open_code_metrics(vec![step("root", -1.0)]).is_none());
        assert!(open_code_metrics(vec![step("root", f64::MAX), step("root", f64::MAX)]).is_none());
    }
}
