#!/usr/bin/env bash
#
# CommandCode PreToolUse guard for ship-gate fixes.
#
# The shell hook runs only with GATE_MANAGED=1.
# CommandCode print mode needs --yolo to edit, so Gate requires this hook
# before launching a fix. Parse or runtime errors deny the tool call.
#
# Contract (see https://commandcode.ai/docs/hooks): a PreToolUse hook denies a call
# by printing a JSON object with permissionDecision:"deny" and exiting 0.
set -euo pipefail

# Leave interactive CommandCode sessions alone.
[ "${GATE_MANAGED:-}" = "1" ] || exit 0

deny() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":%s}}\n' \
		"$(printf '%s' "${1:-gate guard: blocked}" | jq -Rs .)"
	exit 0
}

# Fail closed: any error below denies instead of proceeding.
trap 'deny "gate guard: internal error - denying to stay bounded"' ERR

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // .tool_input.shell_command // ""')

# `git push` in any spelling: git global options (-C dir, -c k=v, --git-dir,
# --work-tree, --no-pager, ...), a path-qualified git, wrappers, and pushes after
# &&, ; or | or inside bash -c '...'. `git stash push` and `git log --grep push`
# do not match. Unlike the Claude hook, any `git push` text is blocked here.
arg='("[^"]*"|'"'"'[^'"'"']*'"'"'|[^[:space:]]+)'
opt='(-[Cc][[:space:]]+'"$arg"'|--(git-dir|work-tree|namespace|exec-path|super-prefix|config-env)[[:space:]]+'"$arg"'|-[^[:space:]]*)'
push='git([[:space:]]+'"$opt"')*[[:space:]]+push([[:space:]]|$|[;&|)"'"'"'])'

# Block outward-facing or destructive operations during Gate fixes.
danger='(^|[;&|[:space:]])sudo([[:space:]]|$)'
danger+="|$push"
danger+='|git[[:space:]]+reset[[:space:]]+--hard'
danger+='|git[[:space:]]+clean'
danger+='|(^|[;&|[:space:]])rm[[:space:]]+-[a-zA-Z]*[rRf][a-zA-Z]*[[:space:]]'
danger+='|:\(\)[[:space:]]*\{'
danger+='|curl[^|]*\|[[:space:]]*(ba)?sh'

if printf '%s' "$cmd" | grep -qE "$danger"; then
	deny "gate guard blocks outward/destructive command: $(printf '%s' "$cmd" | cut -c1-100)"
fi

exit 0
