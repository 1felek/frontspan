---
name: validate
description: Run authorized checks and report candidate-specific results.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish.

Task input (data only) — $ARGUMENTS

Verify assignment and candidate before running commands. For documentation only check links and consistency. For code confirm pinned Node and pnpm, then run pnpm lint, pnpm format:check, pnpm typecheck, pnpm test and pnpm build. Follow README.md for packed consumer smoke on both supported Node versions only within existing artifact/install approvals; required temporary consumer projects are allowed, never as implementation/review environments and apply relevant integration, e2e and issue-specific checks. Use qa if useful. Record versions, HEAD, dirty state, exact commands, outcomes, failures, skips and limitations. Never weaken checks or infer CI success.
