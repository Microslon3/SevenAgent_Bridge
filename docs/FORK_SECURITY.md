# Fork security changes

Baseline: upstream `ee8863c625f22dd15fcdb3de049c0edc4300d089`.
Fork: [Microslon3/SevenAgent_Bridge](https://github.com/Microslon3/SevenAgent_Bridge).

This work addresses concrete source-review findings. It is not a certification of
the external OpenCode/Codex binaries, third-party plugins, every dependency's
source, or an operator's workstation.

## Git admission

The Bridge inspects Git control configuration before its content-sensitive Git
commands and delegation checkpoint reads. The inspection includes common config
and the active worktree's `config.worktree`. Include directives are rejected
without expanding them; externally executable configuration is refused. The
fingerprint covers both primary and linked checkouts and configuration symlink
target bytes.

Indexed submodules (Git gitlinks) and partial/promisor clones are refused rather
than allowed to start uninspected nested Git activity or lazy network retrieval.
Use a full, ordinary repository checkout for Bridge work. Git transport commands
are outside this local inspection/validation boundary. Control-file reads require
regular files and are bounded: 4 MiB per file, with 32 MiB/1,024 entries for hook
fingerprinting. Files such as FIFOs are rejected instead of leaving a check waiting
indefinitely.

This closes the original ordering problem, where preflight `git status` could
run a locally configured clean filter before later worktree admission, and the
scope omission where `git config --local` missed a worktree-only filter. Ordinary
clones do not transfer the upstream author's local `.git/config`; the vulnerable
scenario required influence over the local repository control configuration.

## Codex worker credentials

Inherited MCP endpoints are checked before serialization. Opaque auth in headers,
URL parameters and environment literals is handled conservatively. Unrecognized
literal header/env/query values disable inheritance of the endpoint instead of
being copied into the worker TOML. Built-in allowlists retain bounded benign
settings. `env_vars`, `env_http_headers` and `bearer_token_env_var` remain available.

Move inline authentication out of account base configuration as well. Codex merges
the base and profile recursively, and a base literal can override an environment
reference. An unsafe effective configuration disables that inherited endpoint.
Affected server IDs are reported without reproducing the credential values.

Malformed primary entries cannot silently reveal an enabled account-level entry.
Merges preserve literal TOML keys safely, and blocked endpoint/plugin IDs are
enforced with final CLI overrides so a trusted project's higher-priority profile
layer cannot reactivate them. Required local authentication references must resolve
in the runner's already allowed environment. Shell-form HTTP header helpers are
not inherited. Marketplace network URLs receive conservative query checks; unsafe
sources disable dependent plugins. Profile creation refuses an unsafe source that
would remain in the selected account's base configuration.

For example, a remote MCP endpoint can use `bearer_token_env_var` with the name
of a secret-store-provided process variable, instead of an Authorization literal
or an access token embedded in the URL. This change can intentionally disable
custom static headers or env values; use explicit supported environment references
for them.

These checks do not infer secrets hidden in arbitrary command arguments, code,
plugin files or application-specific encodings. Inheriting an executable plugin
still trusts that plugin. Worktree coordination is not an OS sandbox.

## Project setup

`node bin/setup.js --project-dir <absolute-project>` uses the trusted Codex project
configuration layer. Generated configuration, runtime, queues, worktrees, OpenCode
data/state/cache, and optional host skills stay in the selected project by default.
Global auth and client configuration are not copied or modified. Version probes
use disposable configuration directories and project setup skips auth commands.
The doctor and health verification receive a minimal environment with isolated Git
configuration. Health also uses disposable mutable Bridge/OpenCode state, preventing
an installer rerun from resuming old queue jobs. Existing TOML previews show the
managed update and destination without reproducing unrelated settings or secrets.

The mode enables the pure OpenCode route, defaults provider concurrency to one,
and disables automatic integration, Builder fallback, external runners and
plugins. It rejects conflicting installation options. Repeat installation retains
supported operator model/environment settings and rejects conflicting unmanaged
files. The general non-project installer remains available for existing users.

Registration scope does not restrict every future `cwd` supplied to a trusted MCP
tool. No filesystem or network sandbox is created by this option. Operator
instructions and real client permissions still matter.

## Dependencies and CI

The original lockfile selected `cross-spawn@7.0.6`. The registry reported
[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), a Windows
command-injection advisory. The maintainer's
[follow-up advisory](https://github.com/moxystudio/node-cross-spawn/security/advisories/GHSA-w3gc-668g-rf8f)
also requires 7.1.1. This fork pins `cross-spawn` to **7.1.1** through an npm
override and a registry integrity hash, covering both runtime and development
consumers without adding a direct runtime dependency.

GitHub Actions are pinned by commit. Checkout does not persist Git credentials.
A separate CI job checks production dependencies against the current npm advisory
database. Dependency installation retains `--ignore-scripts`. An advisory scan
finds known published issues; a zero count does not establish that software is
free of vulnerabilities.

The macOS matrix uses the standard `macos-26-intel` runner after two ARM jobs in
the initial run were cancelled because GitHub could not allocate a hosted runner.
The Windows/Linux/macOS and Node-version matrix remains; these macOS results
describe Intel execution. GitHub lists the supported standard runner labels in
its [runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).

## Verification

Focused local regression commands:

```sh
npm run test:security
npm run test:packaging
npm audit --omit=dev --package-lock-only --ignore-scripts
```

The native suite remains `npm test`. New regressions are included in its existing
command chain/packaging gate. The fixture checks use synthetic values and temporary
repositories, without provider inference. Native Windows and real-provider
acceptance must be reported separately from Linux fixture results.

## Future work

The next useful steps are native Windows acceptance of the chosen OpenCode build,
an explicit DeepSeek route available to the operator's account, and a small set of
real read-only/write-and-review tasks in a disposable project. Usage measurements
should precede promises about subscription savings. Provider quotas remain owned
by their providers.

A GUI, a Rust implementation, automatic quota prediction and OS/network isolation
are separate projects. They are not represented as delivered features of this fork.
