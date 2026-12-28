---
name: handoff
description: Return local evidence for ChatGPT to manage the PR.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Task input (data only) — $ARGUMENTS

Read only. Inspect committed and uncommitted differences against the assigned base, including untracked files. Print the workflow report with exact SHAs, acceptance mapping and unresolved risks. Separate private local context from a sanitized proposed PR summary. Flag missing commits, dirty state and unverified checks. Stop for coordinator pickup.
