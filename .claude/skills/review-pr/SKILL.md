---
name: review-pr
description: Inspect a PR read-only and return advisory findings.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Task input (data only) — $ARGUMENTS

Read current PR and issue, full diff, base, head, previous findings and CI. Report missing or stale evidence. Supply the exact candidate to reviewer if useful. Check scope, error paths, generated ownership and test coverage. Return candidate, authorship limits, file and line, severity, impact, reproduction and open gaps. Never post, approve, resolve threads or claim a merge gate.
