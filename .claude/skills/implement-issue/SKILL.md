---
name: implement-issue
description: Develop one assigned issue or repair locally.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish.

Task input (data only) — $ARGUMENTS

Require the assignment in the workflow. Check pwd, git rev-parse --show-toplevel, git branch --show-current, git status --short --branch, git rev-parse HEAD and base ancestry. Record pre-existing edits and require authorized branch state. For repairs match the supplied PR head and base. Stop on mismatch. Read the required project docs, issue, accepted ADRs and affected module specs. Plan against each criterion, optionally consult lead, and implement with one writer (primary or developer). Add edge and failure coverage. Follow .claude/skills/validate/SKILL.md. Inspect the diff and git diff --check. Leave changes uncommitted unless the maintainer explicitly authorizes the exact scoped commit and applicable checks succeeded. Follow .claude/skills/handoff/SKILL.md even when blocked.
