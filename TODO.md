# TODO

## Herdr Core (`hc`) as the agent runtime

Agents work through Herdr Core by default (see `agents/AGENTS.md` and the `herdr-core` skill).
The workflow is one Claude session that manages everything, delegating through `hc`.

- [ ] Design a space-based coordinator: one coordinator agent per Herdr space (project or task), delegating to workers through `hc run --bg` with templates, `hc wait --children`, and `hc send` reports.
  Decided (2026-12-03): no main Claude above the spaces; the user talks to each space's coordinator directly and switches spaces to move between projects.
  Decided (2026-12-03): every implementer gets its own git worktree and branch; the coordinator reviews and merges each branch.
- [ ] Track `hc` templates (`~/.config/herdr-core/templates/*.md`) in a new stow package, e.g. implementer, reviewer, and simplifier roles.
- [ ] Update the Noctalia agents plugin (`noctalia/.config/noctalia/local-plugins/agents/usage.py`) to read live sessions from `hc` instead of `herdr agent list`.

## Retire `crew`

`crew` is no longer used; the coordinator replaces it.
Remove it and everything that only exists for it:

- [ ] `scripts/.local/bin/crew`, `zsh/.config/zsh/completions/_crew`, and crew entries in `zsh/.config/zsh/.shortcutrc` and `deps.conf`.
- [ ] `agents/.config/opencode/skills/crew/`, `opencode/.config/opencode/commands/crew.md`, and `commandcode/.commandcode/hooks/crew-guard.sh` (plus its entry in `commandcode/.commandcode/settings.json`).
- [ ] Crew handling in `scripts/.local/bin/gate`, `scripts/.local/bin/ai-branch-name`, `scripts/.local/bin/amp-global-sync`, `amp/.config/amp/plugins/workflow-guardrails.ts`, and `agents/.claude/settings.json`.
- [ ] Crew references in `agents/.config/opencode/skills/ship-gate/` and `init-agents-md/`, `amp/.config/amp/AGENTS.md`, and the docs (`docs/WORKFLOW.md`, `agents/README.md`, `scripts/README.md`, `opencode/README.md`).
- [ ] Crew tests in `tests/agent-workflow.test.ts`.

## Fixes

- [ ] `make agents-sync` fails: the AWS skills (`amazon-bedrock`, `aws-*`) were installed into `~/.agents/skills` as real folders on 2026-11-04, and the script refuses to replace them with links.
  Replace them with links to this repo's copies, then rerun.
