#!/usr/bin/env bash
#
# Claude Code PreToolUse hook: ask before any spelling of `git push`.
#
# The static `Bash(git push*)` ask rule only sees a literal `git push` prefix.
# This hook also catches git's global options (`-C dir`, `-c k=v`, `--git-dir`,
# `--work-tree`, `--no-pager`, ...), a path-qualified git, env/sudo style
# wrappers, and pushes after `&&`, `;`, `|` or inside `bash -c '...'`.
# `git stash push`, `git log --grep push` and quoted text such as
# `echo git push` do not match.
#
# Usage: push-guard.sh [ask|deny]   (default ask)
# Claude Code uses the default. Codex runs it with `deny` from ~/.codex/hooks.json
# because workers run --yolo, where an ask cannot be answered; the same stowed
# file (~/.claude/hooks/push-guard.sh) serves both tools.
# Input: Claude's `.tool_input.command` string, or Codex's command as a string or
# an argv array (also `.tool_input.cmd`). Input with no command is left alone.
# The hook fails closed to the chosen decision.
# Needs only bash, jq and grep; no network.
set -euo pipefail

decision=${1:-ask}
case "$decision" in ask | deny) ;; *) decision=deny ;; esac

ask() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":%s}}\n' \
		"$decision" "$(printf '%s' "${1:-push guard: confirm this push}" | jq -Rs .)"
	exit 0
}

trap 'ask "push guard: internal error - stopping to stay safe"' ERR

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '(.tool_input.command // .tool_input.cmd // "") | if type == "array" then map(if test("[[:space:]]") then "\u0027" + . + "\u0027" else . end) | join(" ") else tostring end')

arg='("[^"]*"|'"'"'[^'"'"']*'"'"'|[^[:space:]]+)'
opt='(-[Cc][[:space:]]+'"$arg"'|--(git-dir|work-tree|namespace|exec-path|super-prefix|config-env)[[:space:]]+'"$arg"'|-[^[:space:]]*)'
wrap='(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|(sudo|env|command|exec|nohup|time|nice|xargs)([[:space:]]+-[^[:space:]]+)*)[[:space:]]+)*'
lead='(^|[;&|({`]|\$\(|[[:space:]]-[A-Za-z]*c[[:space:]]+["'"'"'])[[:space:]]*'
push="${lead}${wrap}([^[:space:]\"']*/)?git([[:space:]]+${opt})*[[:space:]]+push([[:space:]]|\$|[;&|)\"'])"

if printf '%s\n' "$cmd" | grep -qE "$push"; then
	ask "push guard: this command publishes commits to a remote: $(printf '%s' "$cmd" | cut -c1-100)"
fi

exit 0
