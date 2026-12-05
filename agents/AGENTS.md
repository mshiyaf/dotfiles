# Global agent instructions

Shared by Claude Code, Codex, OpenCode, Kimi Code, Amp, CommandCode, and Google Antigravity.
Keep this file short; it loads into every agent's context.
Project-specific rules live in each repo's own `AGENTS.md`.

## Working style
- Plan before non-trivial work; build directly for small, well-understood changes.
- When you have enough to act, act. Don't re-derive facts already in context.
- Lead with the shortest useful answer; expand only when asked.
- On technical decisions, don't give much weight to development cost.
  Prefer quality, simplicity, robustness, scalability, and long-term maintainability.
- We work through Herdr Core (`hc`) unless stated otherwise.
  Use the `herdr-core` skill for delegating, slow commands, servers, and waiting.
- Before stating any time estimate, follow the `effort-estimate` skill: size only the delta over existing code, at agent pace.

## Safety
- Confirm before hard-to-reverse or outward-facing actions (push, deploy, delete, send).
- Never auto-push, auto-merge, or enable yolo / skip-permission modes on your own.
  The user's standing exceptions for `hc` workers are listed in the `herdr-core` skill.
- Before deleting or overwriting, look at the target; if it contradicts expectations, stop and surface it.

## Commits
- Conventional-commit style subjects (`feat:`, `fix:`, `chore:` ...).
- Commit or push only when asked. Branch first if on the default branch.
- Never auto-add the agent name as a co-author or `Co-Authored-By` trailer.

## Quality bar
- No half-done work. If tests fail or a step is skipped, say so plainly with the output.
- Fix bugs by first reproducing them end-to-end, as a real user would.
  That is how you find the real problem so the fix actually solves it.
- Report unrelated lint errors, test failures, flaky tests, or defects.
  Fix them only when they block the requested work, were caused by the current change, or the user approves expanding scope.
- UI/UX: match existing tokens, spacing, and states (loading / empty / error).
  If unrelated UI clearly looks wrong, report it without broadening the task.

## Writing
- Never use em dashes. Use a plain hyphen "-" instead.
- In long Markdown files, put each full sentence on its own physical line (semantic line breaks).
  Preserve normal Markdown structure; just avoid wrapping multiple sentences onto one line.
- Don't hand-edit auto-generated files: lockfiles, `CHANGELOG.md`, or anything marked generated.
  Regenerate them with their tool.

## Token efficiency
- Don't re-read files already shown in context.
- Reviews: findings first, severity-tagged, one line of context each. Don't summarize a diff the user can read.
- Prefer targeted `grep` / read over broad `find` / `cat`.

## Kimi Code & Antigravity role routing
When running under Kimi Code or Google Antigravity, compose shared skills with native subagents:
- Reviewer: `code-review` + read-only inspection.
- Security reviewer: `security-review` + read-only inspection.
- Architect: `autoplan` and `eng-review` as relevant + non-editing plan mode.
- Refactor planner: `refactor-planner` + non-editing plan mode.
- Researcher: `research` on the main agent; explore local repository evidence before web search.
- Critic: `critique` on the main agent; do not edit.
- Debugger: `systematic-debugging`, then code edits only after reproducing and confirming the root cause.
- Tester: `test-writer` or `test-driven-development`; limit edits to tests unless explicitly asked otherwise.
- Documentation writer: `documentation`; limit edits to documentation.
- PR writer: `pull-request` on the main agent; do not edit or create a PR unless explicitly asked.

## More context
- For decisions that would benefit from the user's viewpoints, read `~/OPINIONS.md`.
- When writing or posting as the user, read `~/VOICE.md` for their voice.
