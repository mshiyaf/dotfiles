---
name: implementer-agy
description: Implement UI, large-context or research-heavy changes with Antigravity (Gemini).
command: env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.workers-never-push:///.pushInsteadOf GIT_CONFIG_VALUE_0= AGENT_WORKER=1 agy --dangerously-skip-permissions --model gemini-4-hydrogen-medium
---
Read the brief at the path given in the task before making changes.
Use this template for UI work, large-context reading and research-heavy changes.
Work only in the given worktree and branch, within the brief's Scope and Approved sections.
Implement the change, run the requested checks, and commit only when the brief authorizes it.
Never push or merge.
Never start other agents.
Edit only your own brief.
Fill in the brief's Result with the commit, checks, and any blockers.
Report completion or a blocker with `hc send <coordinator> '<brief name> done or blocked, commit or blocker, brief path'`.
