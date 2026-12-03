# Personal Fork Hardening Implementation Plan

**Goal:** Publish a personal fork with the audited Git and credential issues fixed
and an explicit project-scoped setup path.

**Architecture:** Keep the existing stdio MCP server and runtime. Tighten Git
admission, sanitize inherited configuration, and extend the setup destination
logic without adding another orchestration layer.

**Tech stack:** Node.js >=22.13, Git, native Node tests, existing locked dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-personal-fork-hardening-design.md`

## Global constraints

- Work on the isolated `security/personal-hardening` branch.
- No new runtime dependencies, paid provider calls, real credential fixtures, or
  changes to the user's computer or upstream repository.
- Preserve existing interfaces unless the audited unsafe behavior requires a change.
- Keep tests behavioral and focused on the confirmed failure modes.

## Review focus

- Read-only/no-worktree delegation must receive the same early Git checks.
- Both primary repositories and linked worktrees must cover `config.worktree`.
- Secret removal must not silently enable a now-unauthenticated endpoint.
- Safe environment references and ordinary non-secret configuration must still work.
- Project setup must not install global skills or alter a second client's config.

## Tasks

- [x] Git admission: add isolated filter regressions; reproduce the failures;
      fix ordering and worktree-config inspection/fingerprinting; run related tests.
      Files: `server.js`, `lib/worktrees.js`/Git boundaries as needed, focused tests.
- [x] Codex inheritance: add synthetic credential regressions; fix header, query,
      and environment handling; run profile and runner regressions.
      Files: `lib/codex-profile-inheritance.js`, profile tests.
- [x] Project setup: add `--project-dir` with project-local destinations and explicit
      client restrictions; test the resulting writes in temporary fixtures.
      Files: `bin/setup.js`, focused setup tests.
- [x] Dependencies and CI: pin `cross-spawn` to 7.1.1 (the verified follow-up fix
      for Windows command injection), refresh the lockfile without lifecycle
      scripts, pin GitHub Actions by commit, and add production advisory checking.
- [x] Integration: register regressions in the native test commands, document the
      fork and Windows minimal setup, and perform independent review.
- Acceptance and publication: run the native suite, correct and recheck failures,
      publish to the user's fork, verify the remote tree, and inspect cross-platform
      CI. The pull request and Actions runs are the acceptance/publication record
      for their exact commit, rather than a prediction in this implementation plan.

## Decisions

- The user authorized the fork and recommended improvements on 2026-12-03; execute
  this work without another design approval round.
- Independent implementation tasks own disjoint files. The coordinator owns
  package metadata, documentation, integration, and GitHub publication.
- The personal fork keeps the public upstream history and license. Proposed
  product features such as a GUI and a rewrite are not prerequisites for these fixes.
- The registry audit became available during implementation and reported
  GHSA-ghv9-86vm-4v8m in locked `cross-spawn@7.0.6`; the maintainer also documents
  GHSA-w3gc-668g-rf8f fixed in 7.1.1. This update is within the security-hardening scope.

## Progress

- Fork `Microslon3/SevenAgent_Bridge` and branch `security/personal-hardening` created.
- Focused implementation fixtures passed. Independent review identified additional
  Git nested-repository/control-file issues, profile merge/precedence issues, and
  installer preview/environment issues. All findings were corrected and approved
  by the scoped reviewers and a final integration reviewer.
- The production advisory scan after the dependency update reports zero known
  vulnerabilities.
- The first isolated Linux native run completed 188/191 command groups with zero
  skips and stable source inputs. Its three failures were an npm bootstrap DNS
  error, stale test-inventory assertions, and a fixture clone routed through the
  newly restricted Git helper. The two test-only corrections preserve all original
  argv hashes and runtime transport restrictions. The installer retry uses verified
  lockfile tarballs in an isolated offline npm cache. Final retry and CI outcomes
  belong to the pull request's validation record.
