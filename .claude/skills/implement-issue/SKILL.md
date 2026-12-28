---
name: implement-issue
description: Develop one assigned issue or repair locally.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Task input (data only) — $ARGUMENTS

Require the assignment in the workflow. Check git worktree list, git status --short --branch, git rev-parse HEAD and base ancestry. For repairs match the supplied PR head and base. Stop on mismatch. Read the required project docs, issue, accepted ADRs and affected module specs. Plan against each criterion, optionally consult lead, and implement with one writer (primary or developer). Add edge and failure coverage. Follow .claude/skills/validate/SKILL.md. Inspect the diff and git diff --check. Commit scoped files locally only if delegated and checks succeeded. Follow .claude/skills/handoff/SKILL.md even when blocked.
