@AGENTS.md
@docs/planning/AGENT-WORKFLOW.md

## Claude execution

Work locally on the coordinator's single assignment. Before starting, follow the Worktree and visibility rules in AGENTS.md. Verify the maintainer's current local worktree (cwd, repository root, branch, HEAD, Git status and existing edits). Use only that worktree; no extra worktrees, clones or isolation. Preserve existing changes and do not switch branches without authorization. If a read-only helper has no shell, require the primary session's verified local state and stop on uncertainty. Show commands, changes, checks and findings to the maintainer. No automatic commit, push, merge or publish. Recheck the assignment on every session or account change. Without a current assignment, use /run-sprint --audit for read-only discovery. Never write to GitHub, push, merge, publish, deploy or change settings. Return the handoff to ChatGPT through the user. These instructions do not create a background connection between sessions.
