# Personal fork hardening

## Intent

Create a maintainable personal fork of `jadAkeel/Agent_MCP-Bridge`, starting at
`ee8863c625f22dd15fcdb3de049c0edc4300d089`. Apply the confirmed security findings
from the source audit and make a minimal Codex-to-OpenCode installation possible
for explicitly selected projects.

## Requirements

- Reject executable Git configuration before any content-sensitive Git command,
  including delegation preflight and jobs that do not create a worktree.
- Inspect and fingerprint both common Git config and per-worktree config. Preserve
  support for benign worktree configuration and existing safe Git overrides.
- Prevent inherited Codex worker profiles from containing inline credentials in
  MCP headers, URL query parameters, or environment maps. Preserve supported
  environment-variable references and disable an endpoint when its required
  authentication cannot be safely inherited.
- Add an explicit project-scoped setup mode. Its default writes must stay in the
  selected project, with no global Codex, Claude, Cursor, skill, or auth edits.
  Existing non-project setup remains backward compatible.
- Document the minimal pure OpenCode route, explicit model selection, secret
  handling, Windows setup, and the limitations of worktrees and local MCP.
- Retain upstream license notices and history. No new runtime dependencies, paid
  provider requests, real credentials in tests, or automatic OS sandbox claims.

## Approach

Use focused changes to the existing Node.js implementation and native fixture
tests. This keeps the fork compatible with upstream and makes each security fix
reviewable. A Rust rewrite or GUI would add a separate maintenance surface and
does not address the confirmed failures, so those remain future options.

## Acceptance

Regression fixtures demonstrate that Git filters never run on rejected input and
that worktree-only configuration cannot bypass inspection. Synthetic credentials
do not survive serialized worker profiles. Project setup writes only to its
selected project by default. Run relevant native tests and the normal suite where
the environment permits; report any verification gaps. Publish the tested work
in the user's fork with a clear change log and setup instructions.
