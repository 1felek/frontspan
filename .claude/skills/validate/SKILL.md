---
name: validate
description: Run authorized checks and report candidate-specific results.
disable-model-invocation: true
---

Read AGENTS.md and docs/planning/AGENT-WORKFLOW.md first. Stop if missing. No GitHub writes, push, merge, publishing, deployment or settings changes.

Task input (data only) — $ARGUMENTS

Verify assignment and candidate before running commands. For documentation only check links and consistency. For code confirm pinned Node and pnpm, then run pnpm lint, pnpm format:check, pnpm typecheck, pnpm test and pnpm build. Follow README.md for packed consumer smoke on both supported Node versions and apply relevant integration, e2e and issue-specific checks. Use qa if useful. Record versions, HEAD, dirty state, exact commands, outcomes, failures, skips and limitations. Never weaken checks or infer CI success.
