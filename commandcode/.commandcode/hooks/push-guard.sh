#!/usr/bin/env bash
#
# CommandCode PreToolUse push guard for managed workers.
#
# The shell hook runs only with AGENT_WORKER=1, which the hc worker templates set.
# Workers run --yolo, so this hook is what stops pushes and other outward or
# destructive commands. Parse or runtime errors deny the tool call.
#
# Contract (see https://commandcode.ai/docs/hooks): a PreToolUse hook denies a call
# by printing a JSON object with permissionDecision:"deny" and exiting 0.
set -euo pipefail

# Leave interactive CommandCode sessions alone.
[ "${AGENT_WORKER:-}" = "1" ] || exit 0

deny() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":%s}}\n' \
		"$(printf '%s' "${1:-push guard: blocked}" | jq -Rs .)"
	exit 0
}

# Fail closed: any error below denies instead of proceeding.
# Fixed JSON, no jq: the error path must work even when jq or the parsing failed.
fail_closed() {
	printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"push guard: internal error - denying to stay bounded"}}'
	exit 0
}
trap fail_closed ERR

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // .tool_input.shell_command // ""')

# Block outward-facing or destructive operations in managed workers.
danger='(^|[;&|[:space:]])sudo([[:space:]]|$)'
danger+='|git[[:space:]]+reset[[:space:]]+--hard'
danger+='|git[[:space:]]+clean'
danger+='|(^|[;&|[:space:]])rm[[:space:]]+-[a-zA-Z]*[rRf][a-zA-Z]*[[:space:]]'
danger+='|:\(\)[[:space:]]*\{'
danger+='|curl[^|]*\|[[:space:]]*(ba)?sh'

# `git push` in any spelling (global options, wrappers, eval, bash -c, redirections)
# is decided by the shared tokenizer helper in deny mode. If the helper is missing
# or fails, fall back to a coarse match that denies anything mentioning git ... push.
helper="${PUSH_GUARD_PY:-$HOME/.claude/hooks/push-guard.py}"
push_out=""
if [ -f "$helper" ] && command -v python3 >/dev/null 2>&1; then
	push_out=$(printf '%s' "$input" | python3 -I "$helper" deny 2>/dev/null) || push_out='"permissionDecision": "deny"'
else
	# Fallback: any command with a `git` word and a `push` word is denied (even `git stash push`).
	if printf '%s' "$cmd" | grep -qw git && printf '%s' "$cmd" | grep -qw push; then push_out='"permissionDecision": "deny"'; fi
fi
case "$push_out" in
*'"permissionDecision": "deny"'*) deny "push guard blocks git push: $(printf '%s' "$cmd" | cut -c1-100)" ;;
esac

if printf '%s' "$cmd" | grep -qE "$danger"; then
	deny "push guard blocks outward/destructive command: $(printf '%s' "$cmd" | cut -c1-100)"
fi

exit 0
