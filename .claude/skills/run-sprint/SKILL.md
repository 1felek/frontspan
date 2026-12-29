---
name: run-sprint
description: Audit the sprint or execute exactly one coordinator assignment.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish.

Task input (data only) — $ARGUMENTS

For --audit or absent assignment, inspect issues, PRs, CI, current local worktree, branch, HEAD and status read-only. Report gaps and stop without edits, tests or delegation. Otherwise verify the named assignment and follow .claude/skills/implement-issue/SKILL.md once. Never advance to another issue.
