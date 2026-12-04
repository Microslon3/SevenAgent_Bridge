---
name: bridge-standalone-opencode
description: Run an operator-approved, standalone OpenCode job with direct executable launch and a limited environment.
---

# Standalone OpenCode

Use this route when the operator chooses the independent `opencode-safe` adapter. It runs in the working directory you select and uses OpenCode's settings and local sign-in there. Bridge-managed jobs use their own locks, worktrees and scope checks.

- Use `node <skill-dir>/scripts/relay.mjs --cd <workspace> --brief <briefing-file> --read-only` for a plan. Resolve `<skill-dir>` to this installed skill's directory. Quote paths containing spaces. You can also send the briefing on stdin and omit `--brief`.
- Add `--model <provider/model>` to pin the model and `--session <ses_id>` to continue a specific session. For an operator-approved write, select `--agent build` and review the resulting diff. The adapter leaves permission decisions to OpenCode. A plan uses the `plan` agent and its configured permissions.
- Read the JSON event stream for the worker result and session ID. Keep briefings and workspace changes separate from active managed Bridge jobs.

OpenCode is resolved from absolute `PATH` entries. On Windows the adapter starts the native executable or resolves the entry from a standard OpenCode npm shim. The operator can set `BRIDGE_STANDALONE_OPENCODE_EXECUTABLE` to an absolute local path for a specific installation.

The child receives system paths, user directories, temporary directories and locale settings. To forward an environment key, set `BRIDGE_STANDALONE_OPENCODE_KEY` in the operator environment and select a matching `--model`. For example, `openai:OPENAI_API_KEY` forwards `OPENAI_API_KEY` for `--model openai/<model>`. Keep the actual key in its environment variable. The version probe uses system settings only.
