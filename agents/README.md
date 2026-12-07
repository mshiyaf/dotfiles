# Agents Dotfiles Package

> 📖 See [`docs/WORKFLOW.md`](../docs/WORKFLOW.md) for the full agentic workflow (playbooks +
> command/skill/config reference).

GNU Stow package for the **shared, cross-agent layer**: the global instruction file
**and** the skills/subagent definitions, symlinked into every AI agent's config so Claude Code,
Codex, OpenCode, Kimi Code, Amp, CommandCode, and Google Antigravity all read the same instructions and portable `SKILL.md` set.

Amp-specific settings, checks, plugins, and routing guidance live in the separate `amp/` Stow package.
Its workflow plugin reports Amp lifecycle state to Herdr and asks before risky shell commands in interactive sessions.
In `hc` workers it rejects those commands without prompting.

## Shared instructions

One canonical file - `agents/AGENTS.md` - symlinked into each host:

```text
agents/AGENTS.md                       <- the real file
  ~/AGENTS.md                          (stowed real file)
  ~/.claude/CLAUDE.md   -> ~/AGENTS.md (Claude Code)
  ~/.codex/AGENTS.md    -> ~/AGENTS.md (Codex)
  ~/.kimi-code/AGENTS.md -> ~/AGENTS.md (Kimi Code)
  ~/.commandcode/AGENTS.md -> ~/AGENTS.md (CommandCode)
  ~/.gemini/antigravity-cli/AGENTS.md -> ~/AGENTS.md (Google Antigravity)
  Amp and Pi read ~/AGENTS.md directly
```

## Shared Skills

Skills use the portable `SKILL.md` format (`name` + `description` + markdown) that every harness supports.
The canonical set lives at `agents/skills/`, a harness-neutral folder that stow does not link on its own.
Claude, Kimi Code, CommandCode, and Google Antigravity link their whole skills dir to it, `agents-sync` puts per-skill links in the shared `~/.agents/skills/` (read by Codex and Pi, alongside third-party skills), and Amp discovers the Claude path:

```text
agents/skills/                         <- canonical SKILL.md set (real files)
  ~/.claude/skills  -> agents/skills   (Claude Code)
  ~/.agents/skills/<name> -> canonical skill dirs (Codex, Pi - alongside third-party skills)
  ~/.kimi-code/skills -> agents/skills (Kimi Code)
  ~/.commandcode/skills -> agents/skills (CommandCode)
  ~/.gemini/antigravity-cli/skills -> agents/skills (Google Antigravity)
  Amp discovers ~/.claude/skills
```

New command-backed skills: `autoplan`, `investigate`, `research`, `critique`, `explain`, and `init-agents-md`.
These replace tool-specific command trees for Claude/Codex.

## Generated Subagents

Role prompts live in a harness-neutral folder; each file has only a `description` in its frontmatter:

```text
agents/roles/*.md                          <- canonical prompts and descriptions
agents/models.json                         <- role -> model and reasoning-effort map
agents/.claude/agents/*.md                 <- generated Claude Code subagents
agents/.codex/agents/*.toml                <- generated Codex subagents
opencode/.config/opencode/prompts/*.md     <- generated body-only OpenCode prompts
```

Kimi Code does not currently document an equivalent format for independently model-pinned custom
role agents.
It uses the shared skills and the native `coder`, `explore`, and `plan` subagents instead;
workflows that require explicit K2.7 or K3 routing select that model explicitly in the launch command.

Run `make agents-sync` after editing a role prompt in `agents/roles/`, `agents/models.json`, or the canonical skill set in `agents/skills/`.
OpenCode reads generated body-only role prompts through config-relative `{file:./prompts/...}` entries in `opencode/.config/opencode/opencode.json`, which also holds its per-role permissions.
These generated prompts intentionally have no frontmatter or generated-file header because OpenCode includes their complete contents in the prompt; `opencode/.config/opencode/prompts/README.md` records their generated status.
Run `agents-sync --check` in verification to fail if generated files are stale or missing.
The sync also creates one directory symlink per shared user skill under `~/.agents/skills/` because Codex follows symlinked skill folders but not Stow's per-file links.
It excludes `.system`, which Codex supplies separately as bundled skills.

Read-only roles (`reviewer`, `security-reviewer`, `critic`, `architect`, `refactor-planner`, `researcher`) get Claude `Read, Grep, Glob, Bash` tools and Codex `sandbox_mode = "read-only"`.
Edit-capable roles (`debugger`, `tester`, `docs-writer`, `pr-writer`) also get Claude `Edit, Write` and Codex `sandbox_mode = "workspace-write"`.

`agents/models.json` is listed in `.stow-local-ignore`, so it stays repo-local and never stows into `$HOME`.

## Claude Code Config

This package owns `~/.claude/settings.json`.
It merges the live settings with permission parity and the statusline command:

- allow `git status`, `git diff`, `git log`, and common test runners without prompting
- ask before `git push`, including spellings with git global options (see Push guard)
- run `~/.local/bin/claude-statusline` for the status line

Write-through the symlink is desired dotfiles behavior: Claude `/config` edits should land in this repo and show in `git diff`.
If Claude Code ever writes via atomic rename, it may replace the symlink with a real file.
After a `/config` change, check `test -L ~/.claude/settings.json`.
If it is no longer a symlink, diff the real file, merge wanted changes into `agents/.claude/settings.json`, remove the real file, and run `make restow-agents`.

## Push guard

Workers never push, so every agent's guard asks or denies every spelling of `git push`, such as `git -C <dir> push`, `git -c k=v push` and `git --no-pager push`.
`git stash push`, `git log --grep push` and `git commit -m "push later"` stay allowed.

- Claude Code: `agents/.claude/hooks/push-guard.sh` (PreToolUse on Bash) asks through a shlex tokenizer (`push-guard.py`, shared with Codex and Command Code) that handles global options, a path-qualified git, wrappers, `&&`, `;`, `|`, redirections, `eval`, `$(...)` and `bash -c '...'`; the `Bash(git push*)` ask rule stays.
- Codex: `agents/.codex/hooks.json` runs `~/.claude/hooks/push-guard.sh deny` as a PreToolUse hook, the same script as Claude (stowed from `agents/.claude/hooks/`), so every spelling above is denied; hooks run outside the approval policy, so this should hold under `--yolo` (to be verified live).
  `ai-launch` links `hooks.json` into `codex-<account>` folders so Work workers get it.
  `default.rules` still prompts for `git push` and value-less global options as a second layer, but prefix rules cannot match an option value, so `git -C <dir> push` is caught only by the hook.
  Restowing must replace the real `~/.codex/hooks.json` with the tracked symlink.
- Command Code: `push-guard.sh` runs the same helper in deny mode (needs `~/.claude/hooks/push-guard.py` stowed, else a coarse `git ... push` deny) and so denies the same spellings, but only when `AGENT_WORKER=1` (hc workers); interactive sessions are not guarded.
- OpenCode: the build agent asks for `git push` plus patterns for `-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--no-pager`, `-P`, `--paginate` and a path-qualified git; `bash -c` falls to the catch-all ask.
- Git-level backstop: every Herdr worker template starts its agent with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.workers-never-push:///.pushInsteadOf GIT_CONFIG_VALUE_0=`, so any `git push` a worker manages to run fails while fetch still works; the coordinator session is not covered.
- Amp: `gitSubcommand` in the workflow guardrails plugin parses global options and blocks `bash -c` and `bash -lc` wrappers.

## Codex Config

Do not symlink `~/.codex/config.toml`.
It contains machine-local churn such as project trust levels and NUX state.
The `codex/` directory is ignored, so it is never a Stow package.

`agents/codex-config.toml.example` is the portable baseline and is ignored by this package's `.stow-local-ignore`.
On each machine, create the real `~/.codex/config.toml` from it if no configuration exists:

```bash
mkdir -p "$HOME/.codex"
[ -e "$HOME/.codex/config.toml" ] || \
  cp agents/codex-config.toml.example "$HOME/.codex/config.toml"
```

If the file already exists, merge the template's settings manually instead of overwriting it.
Do not copy `[projects."..."]` `trust_level` entries, TUI NUX state, credentials, or absolute machine-specific command paths.
Codex recreates trust entries when you explicitly trust each project.

The package includes `agents/.codex/rules/default.rules` using Codex `prefix_rule()` syntax.
It allows git status/diff/log and common test runners, prompts for `git push`, and leaves everything else to the approval policy.
Codex discovers user skills from `~/.agents/skills`.
Keep that path as a real directory so `agents-sync` can link the shared skills alongside third-party skills without replacing them.
The legacy `~/.codex/skills` path is not managed by this package.

## Install / update

Stow refuses to overwrite real files/dirs, so clear conflicting paths first:

```bash
# 1. Back up an existing real global CLAUDE.md (e.g. from another tool)
[ -e "$HOME/.claude/CLAUDE.md" ] && [ ! -L "$HOME/.claude/CLAUDE.md" ] && \
  mv "$HOME/.claude/CLAUDE.md" "$HOME/.claude/CLAUDE.md.bak"

# 2. Claude can use the shared skills symlink. Keep Codex's user skills as a
# real directory so Stow links shared skills alongside third-party skills.
rmdir "$HOME/.claude/skills" 2>/dev/null || true
mkdir -p "$HOME/.agents/skills"

# 3. Back up a real Claude settings file before stowing this package
[ -e "$HOME/.claude/settings.json" ] && [ ! -L "$HOME/.claude/settings.json" ] && \
  mv "$HOME/.claude/settings.json" "$HOME/.claude/settings.json.pre-stow.bak"

# New machine: install the active package set.
make agents-sync && make stow

# Existing machine after pulling changes: refresh the active package set.
make agents-sync && make restow
```

When a pull moves or removes files inside a package, unstow that package before pulling so Stow can still find the old links, then restow after.
For example, the move of shared skills to `agents/skills/` and roles to `agents/roles/` needs:

```bash
make unstow PKG="agents opencode"   # before pulling
git pull
make agents-sync && make restow     # after pulling
find ~/.config/opencode -xtype l    # should print nothing
```

`make stow` creates missing links.
`make restow` refreshes links that are already managed by the selected packages and creates newly added links.
Both use the same default package set: `agents`, `alacritty`, `fastfetch`, `git`, `herdr`, `kitty`, `niri`, `noctalia`, `nvim`, `opencode`, `scripts`, `tmux`, `zprofile`, `zsh`, and `zshenv`.
Use `make restow-agents`, `make restow-opencode`, or `make restow-scripts` only when updating that package alone.

Codex provides its bundled system skills separately from user-authored skills.
`agents-sync` excludes the canonical set's `.system` directory from `~/.agents/skills`, avoiding duplicate built-ins while continuing to share user skills.
On an older setup, `agents-sync` removes only the legacy links managed by this repository under `~/.codex/skills` and preserves Codex's `.system` directory.

`~/AGENTS.md` and `~/.codex/AGENTS.md` do not usually exist yet, so they stow cleanly.

## Verify

```bash
make verify-agent-workflow
readlink -f ~/.claude/CLAUDE.md ~/.codex/AGENTS.md ~/.kimi-code/AGENTS.md   # -> agents/AGENTS.md
readlink -f ~/.claude/skills ~/.kimi-code/skills                                                        # -> the shared skills dir
readlink -f ~/.agents/skills/code-review/SKILL.md                                                       # -> the canonical shared skill
readlink -f ~/.claude/settings.json ~/.claude/agents/reviewer.md ~/.codex/agents/reviewer.toml
agents-sync --check
ls ~/.claude/skills ~/.agents/skills | sort -u | head                     # same skill set
```

## Notes

- The legacy `opencode/` package owns `~/.config/opencode/opencode.json`, `tui.json`, `commands/`, `themes/` and generated body-only role prompts; it no longer gets shared instructions or skills.
- The `amp/` package owns `~/.config/amp/settings.json`, Amp-specific guidance, checks, and plugins.
- Keep `AGENTS.md` short - it loads into every agent's context on every session.
