# TODO

## Herdr Core (`hc`) as the agent runtime

Agents work through Herdr Core by default (see `agents/AGENTS.md` and the `herdr-core` skill).
The workflow is one Claude session that manages everything, delegating through `hc`.
Plan and open questions: [Agentic setup plan](https://claude.ai/artifact/KmHhDTnKT8CVNvQgLbWuLa).
Research it builds on: [Agentic development setup: Herdr, Claude, and Pi](https://ampcode.com/artifacts/agentic-development-setup-herdr-claude-and-pi-2b8f8ca0-2250-44c5-b0fc-e056b9093c20) (Amp, public).

- [ ] Design a space-based coordinator: one coordinator agent per Herdr space (project or task), delegating to workers through `hc run --bg` with templates, `hc wait --children`, and `hc send` reports.
  Decided (2026-12-03): no main Claude above the spaces; the user talks to each space's coordinator directly and switches spaces to move between projects.
  Decided (2026-12-03): every implementer gets its own git worktree and branch; the coordinator reviews and merges each branch.
  Decided (2026-12-03): the coordinator is always Claude.
  Workers can be Claude (2 accounts), Codex (2 accounts) or Amp, chosen by remaining quota (`ai-usage --json`); model and effort are chosen by task complexity.
  Decided (2026-12-03): `ai-account switch` sets one login per tool for the whole machine, so second accounts run as native workers through a login-folder launcher, not through Amp.
  Hard requirement: every session, from any account, resumes from any terminal with plain `claude --resume` / `codex resume`.
  Amp stays an extra worker; `ai-usage` reports its quota as unknown.
  Decided (2026-12-03): any tool we adopt must run the real CLIs and leave sessions in their normal place.
  T3 Code is dropped: OpenCode history kept inside it couldn't be resumed elsewhere, and Herdr's phone app already opens the real terminal.
- [ ] Build the login-folder launcher for `hc` workers.
  Each account folder (e.g. `~/.local/share/ai-accounts/claude-personal/`) holds only the login (`.credentials.json` / `auth.json`); everything else links back to `~/.claude` or `~/.codex`, so history, settings, hooks and skills are shared.
  Workers start with `CLAUDE_CONFIG_DIR` / `CODEX_HOME` set to that folder; your own sessions keep the default home.
  Verify first: what in Claude's `.claude.json` can be shared without mixing accounts, that Codex state databases are safe across two homes, and that a worker's session resumes from a plain terminal.
- [ ] Pilot two extra worker pools (checked 2026-12-05; map: [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6)).
  Command Code (`cmd`): bulk tier for tests, docs, lint and renames on cheap open models; Go now, GOAT ($10, capped per 5 h and week) next, MOAT (pay-as-you-go credits, no 5 h or weekly cap) only if credit spend grows.
  It runs in `hc` by full path but reports no status, so use bounded `cmd -p` tasks or add a status hook.
  agy: UI, large-context reading and research on its own Google quota.
  Google's terms (section 6) allow calling the unmodified harness from another agent and headless `agy -p`; they ban reusing its OAuth tokens, modifying or proxying it, and pooling access.
  So: official binary only, no login-folder launcher or account switching, and a person answers its permission prompts.
- [ ] Build a "space board" herdr-app mod beside the coordinator pane: brief checklist, running workers (`hc ls --json` with `brief=` / `pool=` labels set at `hc run`), merge queue, quota (`ai-usage --json`, agy excluded) and a worker preview drawer (`hc read`).
  Toggle on `Ctrl+Shift+B`, pause polling while hidden. Mock-up in the [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6).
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
