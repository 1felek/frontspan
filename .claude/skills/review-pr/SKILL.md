---
name: review-pr
description: Inspect a PR read-only and return advisory findings.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish.

Task input (data only) — $ARGUMENTS

Read current PR and issue, full diff, base, head, previous findings and CI. Report missing or stale evidence. Inspect the exact candidate read-only in the current local worktree with source edits paused. Verify candidate identity before and after; report unavailable local access as a blocker. Remote PR inspection is supplemental only. Check scope, error paths, generated ownership and test coverage. Return candidate, authorship limits, file and line, severity, impact, reproduction and open gaps. Never post, approve, resolve threads or claim a merge gate.
