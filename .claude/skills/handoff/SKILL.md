---
name: handoff
description: Return local evidence for ChatGPT to manage the PR.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish.

Task input (data only) — $ARGUMENTS

Read only. Inspect committed and uncommitted differences against the assigned base, including untracked files. Print the workflow report with exact SHAs, acceptance mapping and unresolved risks. Separate private local context from a sanitized proposed PR summary. Report intentional uncommitted state, scoped candidate identity, ownership, unverified checks and required operation approvals; do not commit or push. Stop for coordinator pickup.
