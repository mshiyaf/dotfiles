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
#
# Two readings of the same stdin; the call is denied if either one denies:
#   1. main_reading: the destructive-command patterns below, and the Python guard
#      unless reading 2 is the installed wrapper with its Go binary (a test pins
#      its hash).
#   2. The wrapper Claude Code and Codex use (~/.claude/hooks/push-guard.sh: the Go
#      binary, or the Python guard where it is not built), which with --client
#      commandcode also reads Command Code's `args` and key aliases. A wrapper that
#      is missing, unusable, fails, or prints anything but its allow line or a denial
#      denies, silence included.

# Leave interactive CommandCode sessions alone.
[ "${AGENT_WORKER:-}" = "1" ] || exit 0

# Run only in a command substitution: its options, trap and `exit` stay there.
main_reading() {
set -euo pipefail
# >>> main reading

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
# is decided by reading 2 when that is the installed wrapper with a runnable Go
# binary, found as push-guard.sh finds it. Otherwise the shared tokenizer helper
# decides here too, in deny mode; PUSH_GUARD_SH can name any program, so setting it
# always keeps this check. If the helper is missing or fails, fall back to a coarse
# match that denies anything mentioning git ... push.
helper="${PUSH_GUARD_PY:-$HOME/.claude/hooks/push-guard.py}"
go=""
if [ -z "${PUSH_GUARD_SH+set}" ]; then
	go=$(command -p readlink -f -- "$HOME/.claude/hooks/push-guard.sh" 2>/dev/null) || go=""
	go=${go:+${go%/*}/push-guard-go/bin/push-guard}
fi
push_out=""
if [ -n "$go" ] && [ -f "$go" ] && [ -x "$go" ] && [ "$(command -p head -c 4 -- "$go" 2>/dev/null)" = $'\x7fELF' ]; then
	: # Reading 2 has to say allow, so a binary that cannot run denies there.
elif [ -f "$helper" ] && command -v python3 >/dev/null 2>&1; then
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
# <<< main reading
}

# For errors outside main's reading. Fixed JSON, so no encoder is needed.
refuse() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"push guard: %s - denying to stay safe"}}\n' "$1"
	exit 0
}

# Both readings get the payload from a file: its exact bytes, NULs included.
scratch=$(/usr/bin/mktemp -d) && [ -n "$scratch" ] || refuse "no scratch directory"
trap '/usr/bin/rm -rf -- "$scratch"' EXIT
/usr/bin/cat >"$scratch/payload" || refuse "could not read the payload"

# Reading 1 goes first: its denial is out as soon as it was before reading 2.
first=$(main_reading <"$scratch/payload")
status=$?
if [ -n "$first" ]; then
	printf '%s\n' "$first"
	exit 0
fi
[ "$status" = 0 ] || refuse "the hook failed"

# Main's patterns again, on what main does not read: every command field, alone
# and with each of `args`. Plain words are unquoted, as the shell reads them alike.
destructive='(^|[;&|[:space:]])sudo([[:space:]]|$)'
destructive+='|git[[:space:]]+reset[[:space:]]+--hard'
destructive+='|git[[:space:]]+clean'
destructive+='|(^|[;&|[:space:]])rm[[:space:]]+-[a-zA-Z]*[rRf][a-zA-Z]*[[:space:]]'
destructive+='|:\(\)[[:space:]]*\{'
destructive+='|curl[^|]*\|[[:space:]]*(ba)?sh'
# shellcheck disable=SC2016 # jq variables, not shell ones
texts=$(/usr/bin/jq -r '
	def bare: sub("[?*]\\z"; "");
	def plain: if test("\\A[A-Za-z0-9_./:=-]+\\z") then . else @sh end;
	def text: if type == "array" then map(strings | plain) | join(" ") else strings end;
	[.tool_input | objects | to_entries[] | .key |= bare] as $fields
	| [$fields[] | select(.key | IN("command", "cmd", "argv", "script", "shell_command", "bash", "shell", "commandLine"))
		| .value | text] as $commands
	| [$fields[] | select(.key == "args") | .value
		| if type == "string" then . as $s | (try fromjson catch null) | if type == "array" then . else [$s] end
		  else . end
		| arrays | text] as $args
	| $commands[] as $command
	| $command, ($args[] | "\($command) \(.)")' "$scratch/payload") || refuse "could not list the commands"
/usr/bin/grep -qE "$destructive" <<<"$texts"
case $? in
0) refuse "this command is outward or destructive" ;;
1) ;;
*) refuse "could not check for destructive commands" ;;
esac

# Reading 2. A name without a slash would be checked here and run from PATH.
guard=${PUSH_GUARD_SH:-${HOME-}/.claude/hooks/push-guard.sh}
# An empty executable runs as an empty script, which prints nothing.
[[ $guard == /* ]] && [ -f "$guard" ] && [ -s "$guard" ] && [ -x "$guard" ] ||
	refuse "the shared guard is not a usable file"
# Bounded here too (the Go binary's own budget is 3 s), well under the hook's 10 s.
/usr/bin/timeout -k 1 4 "$guard" deny --dialect zsh --client commandcode \
	<"$scratch/payload" >"$scratch/second" 2>/dev/null ||
	refuse "the shared guard failed"
# An allow has to be said: silence is what a damaged guard prints too.
/usr/bin/jq -es '. == [{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "allow"}}]' \
	"$scratch/second" >/dev/null 2>&1 && exit 0
# The guard's bytes are never passed on: the denial is built here from its reason.
denial=$(/usr/bin/jq -cs 'select(length == 1 and .[0].hookSpecificOutput.permissionDecision == "deny")
	| {hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny",
		permissionDecisionReason: ((.[0].hookSpecificOutput.permissionDecisionReason | strings) // "push guard: blocked")}}' \
	"$scratch/second" 2>/dev/null) && [ -n "$denial" ] || refuse "unexpected output from the shared guard"
printf '%s\n' "$denial"
exit 0
