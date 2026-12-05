//! Pure worktree cleanup and retention decisions.
//!
//! Git commands, filesystem probes and artifact measurement stay in Node. This
//! module decides whether a worktree may be removed, how its branch is cleaned
//! and which committed-worktree sweep rows are finished or skipped.

use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorktreePolicyRequest {
    CleanupDecision {
        cleanup_mode: String,
        has_path: bool,
        success: bool,
        branch: String,
        expected_branch_oid: String,
        actual_branch_oid: String,
    },
    BranchCleanupDecision {
        branch: String,
        expected_branch_oid: String,
        branch_ref_exists: bool,
    },
    EmptyRetryDecision {
        mode: String,
        worktree_path: String,
        changed_files: i64,
        exists: bool,
        base_commit: String,
        status_exit_code: i64,
        status_stdout: String,
        head_exit_code: i64,
        head_stdout: String,
    },
    SweepDecision {
        worktree_path: String,
        missing: bool,
        durable_cleanup: bool,
        cleanup_label: String,
        already_swept: bool,
        has_cwd: bool,
        project_root: String,
    },
}

pub fn handle(request: WorktreePolicyRequest) -> Value {
    match request {
        WorktreePolicyRequest::CleanupDecision {
            cleanup_mode,
            has_path,
            success,
            branch,
            expected_branch_oid,
            actual_branch_oid,
        } => cleanup_decision(
            &cleanup_mode,
            has_path,
            success,
            &branch,
            &expected_branch_oid,
            &actual_branch_oid,
        ),
        WorktreePolicyRequest::BranchCleanupDecision {
            branch,
            expected_branch_oid,
            branch_ref_exists,
        } => branch_cleanup_decision(&branch, &expected_branch_oid, branch_ref_exists),
        WorktreePolicyRequest::EmptyRetryDecision {
            mode,
            worktree_path,
            changed_files,
            exists,
            base_commit,
            status_exit_code,
            status_stdout,
            head_exit_code,
            head_stdout,
        } => empty_retry_decision(
            &mode,
            &worktree_path,
            changed_files,
            exists,
            &base_commit,
            status_exit_code,
            &status_stdout,
            head_exit_code,
            &head_stdout,
        ),
        WorktreePolicyRequest::SweepDecision {
            worktree_path,
            missing,
            durable_cleanup,
            cleanup_label,
            already_swept,
            has_cwd,
            project_root,
        } => sweep_decision(
            &worktree_path,
            missing,
            durable_cleanup,
            &cleanup_label,
            already_swept,
            has_cwd,
            &project_root,
        ),
    }
}

pub fn cleanup_decision(
    mode: &str,
    has_path: bool,
    success: bool,
    branch: &str,
    expected_branch_oid: &str,
    actual_branch_oid: &str,
) -> Value {
    if !has_path || mode == "never" {
        return json!({
            "action": "skip",
            "reason": if mode == "never" { "configured never" } else { "no worktree" },
        });
    }
    if mode == "on_success" && !success {
        return json!({ "action": "skip", "reason": "job did not finish successfully" });
    }
    if !expected_branch_oid.is_empty() && actual_branch_oid != expected_branch_oid {
        return json!({
            "action": "retain",
            "reason": "source_branch_identity_changed",
            "error": "The source branch changed after its last content check; the worktree was retained.",
        });
    }
    let force = mode == "always" || mode == "on_success";
    let branch_ref = if branch.is_empty() || branch == "HEAD" {
        String::new()
    } else {
        format!("refs/heads/{branch}")
    };
    json!({
        "action": "remove",
        "force": force,
        "branchRef": branch_ref,
        "expectedBranchOid": expected_branch_oid,
    })
}

pub fn branch_cleanup_decision(
    branch: &str,
    expected_branch_oid: &str,
    branch_ref_exists: bool,
) -> Value {
    if branch.is_empty() || branch == "HEAD" {
        return json!({
            "action": "skip",
            "reason": "worktree had no removable local branch",
        });
    }
    if !expected_branch_oid.is_empty() {
        return json!({ "action": "delete", "expectedBranchOid": expected_branch_oid });
    }
    if !branch_ref_exists {
        return json!({
            "action": "already_absent",
            "reason": "the worktree's local branch no longer existed",
        });
    }
    json!({
        "action": "partial",
        "error": "The source branch identity could not be captured before worktree removal.",
    })
}

fn valid_commit(value: &str) -> bool {
    (40..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[allow(clippy::too_many_arguments)]
pub fn empty_retry_decision(
    mode: &str,
    worktree_path: &str,
    changed_files: i64,
    exists: bool,
    base_commit: &str,
    status_exit_code: i64,
    status_stdout: &str,
    head_exit_code: i64,
    head_stdout: &str,
) -> Value {
    if mode != "write" || worktree_path.is_empty() || changed_files > 0 || !exists {
        return json!({ "remove": false, "reason": "" });
    }
    if !valid_commit(base_commit) {
        return json!({ "remove": false, "reason": "the worktree's base commit is not recorded" });
    }
    if status_exit_code != 0 || !status_stdout.trim().is_empty() {
        return json!({ "remove": false, "reason": "the worktree has changes, untracked or ignored files" });
    }
    if head_exit_code != 0 || !head_stdout.trim().eq_ignore_ascii_case(base_commit) {
        return json!({ "remove": false, "reason": "the worktree is not at its base commit" });
    }
    json!({ "remove": true, "reason": "" })
}

fn starts_with_cleanup_label(value: &str) -> bool {
    if value == "retained_for_review" {
        return true;
    }
    for label in ["retained", "skipped", "failed", "partial", "success"] {
        if value == label {
            return true;
        }
        if let Some(rest) = value.strip_prefix(label)
            && rest
                .chars()
                .next()
                .is_some_and(|next| !next.is_alphanumeric() && next != '_')
        {
            return true;
        }
    }
    false
}

pub fn sweep_decision(
    worktree_path: &str,
    missing: bool,
    durable_cleanup: bool,
    cleanup_label: &str,
    already_swept: bool,
    has_cwd: bool,
    project_root: &str,
) -> Value {
    if worktree_path.is_empty() || already_swept {
        return json!({ "action": "skip", "reason": "empty_or_swept" });
    }
    if missing {
        return json!({ "action": "finish", "reason": "missing" });
    }
    if durable_cleanup {
        return json!({ "action": "finish", "reason": "durable_cleanup" });
    }
    if starts_with_cleanup_label(cleanup_label) {
        return json!({ "action": "finish", "reason": "cleanup_decided" });
    }
    if !has_cwd || project_root.is_empty() {
        return json!({ "action": "skip", "reason": "no_project_root" });
    }
    json!({ "action": "cleanup" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_modes_and_branch_identity_are_fenced() {
        assert_eq!(
            cleanup_decision("never", true, true, "", "", "")["action"],
            "skip"
        );
        assert_eq!(
            cleanup_decision("on_success", true, false, "", "", "")["reason"],
            "job did not finish successfully"
        );
        assert_eq!(
            cleanup_decision("always", false, true, "", "", "")["reason"],
            "no worktree"
        );
        let retained = cleanup_decision("always", true, true, "b", "aaa", "bbb");
        assert_eq!(retained["action"], "retain");
        let remove = cleanup_decision("on_success", true, true, "b", "aaa", "aaa");
        assert_eq!(remove["action"], "remove");
        assert_eq!(remove["force"], true);
        assert_eq!(remove["branchRef"], "refs/heads/b");
        assert_eq!(branch_cleanup_decision("HEAD", "x", true)["action"], "skip");
        assert_eq!(branch_cleanup_decision("b", "x", true)["action"], "delete");
        assert_eq!(
            branch_cleanup_decision("b", "", false)["action"],
            "already_absent"
        );
        assert_eq!(branch_cleanup_decision("b", "", true)["action"], "partial");
    }

    #[test]
    fn empty_retry_and_sweep_decisions_cover_edges() {
        assert_eq!(
            empty_retry_decision(
                "read",
                "p",
                0,
                true,
                &"a".repeat(40),
                0,
                "",
                0,
                &"a".repeat(40)
            )["remove"],
            false
        );
        assert_eq!(
            empty_retry_decision(
                "write",
                "p",
                1,
                true,
                &"a".repeat(40),
                0,
                "",
                0,
                &"a".repeat(40)
            )["remove"],
            false
        );
        assert_eq!(
            empty_retry_decision("write", "p", 0, true, "bad", 0, "", 0, "")["reason"],
            "the worktree's base commit is not recorded"
        );
        assert_eq!(
            empty_retry_decision("write", "p", 0, true, &"a".repeat(40), 1, "", 0, "")["reason"],
            "the worktree has changes, untracked or ignored files"
        );
        assert_eq!(
            empty_retry_decision("write", "p", 0, true, &"a".repeat(40), 0, "", 1, "")["reason"],
            "the worktree is not at its base commit"
        );
        assert_eq!(
            empty_retry_decision(
                "write",
                "p",
                0,
                true,
                &"a".repeat(40),
                0,
                "",
                0,
                &"A".repeat(40)
            )["remove"],
            true
        );
        assert_eq!(
            sweep_decision("", false, false, "", false, true, "/x")["action"],
            "skip"
        );
        assert_eq!(
            sweep_decision("p", true, false, "", false, true, "/x")["action"],
            "finish"
        );
        assert_eq!(
            sweep_decision("p", false, true, "", false, true, "/x")["action"],
            "finish"
        );
        assert_eq!(
            sweep_decision("p", false, false, "retained_for_review", false, true, "/x")["action"],
            "finish"
        );
        assert_eq!(
            sweep_decision("p", false, false, "", true, true, "/x")["action"],
            "skip"
        );
        assert_eq!(
            sweep_decision("p", false, false, "", false, false, "")["action"],
            "skip"
        );
        assert_eq!(
            sweep_decision("p", false, false, "", false, true, "/x")["action"],
            "cleanup"
        );
    }
}
