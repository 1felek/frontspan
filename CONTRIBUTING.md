# Contributing

Frontspan is in [Sprint 3](docs/planning/SPRINT-03.md). Please discuss changes in an issue before implementation. Accepted ADRs govern architecture; proposals are not commitments. Run the [contributor checks](README.md#contributor-checks) before opening an implementation pull request. Use the published sprint handoff and assigned file ownership; claim one eligible issue and work in the maintainer's current local worktree, with one source writer and no additional worktrees or clones.

Use focused branches and pull requests targeting main. Include issue references, acceptance criteria, validation results and any unresolved risks. Follow the [delegated development policy](docs/planning/AUTONOMOUS-DEVELOPMENT.md). Main is protected with required CI and zero native approvals. Routine changes require independent read-only local review and explicit maintainer authorization for commit, push and squash merge. No auto-merge. Independent review is not a native required check; security-critical, architecture, policy and release changes still require explicit maintainer approval. Do not bypass review or CI.

Use synthetic API examples and avoid proprietary or personal information. Report security concerns privately to the maintainers rather than publishing exploitation details in issues. Dependency and copied-code licensing must be reviewed; follow the Apache-2.0 license and preserve required notices.

Report the exact host, runtime, test commands, and skipped checks. Positive production import is currently verified only on macOS with the reviewed sandbox; synthetic codegen tests need not depend on the importer. Do not describe unsupported-host rejection as positive cross-platform support. See the [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md).

See [AGENTS.md](AGENTS.md), the [issue workflow](docs/planning/ISSUE-WORKFLOW.md), and the [roadmap](docs/planning/ROADMAP.md).
