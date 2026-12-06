#!/usr/bin/env bash
#
# Hook entry point: ask (Claude Code) or deny (Codex, workers run --yolo) before
# any spelling of `git push`. Usage: push-guard.sh [ask|deny]   (default ask)
#
# The checking is done by push-guard.py beside this file (shlex tokenizer, see its
# header). This wrapper only runs it and fails closed: if python3 is missing, the
# helper crashes or prints invalid output, it prints the chosen decision itself,
# with no jq. One stowed copy (~/.claude/hooks/) serves both Claude and Codex.
set -u

decision=${1:-ask}
case "$decision" in ask | deny) ;; *) decision=deny ;; esac

fail() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"push guard: could not check this command (%s) - stopping to stay safe"}}\n' "$decision" "$1"
	exit 0
}

helper="${BASH_SOURCE[0]%/*}/push-guard.py"
[ -f "$helper" ] || fail "helper missing"
command -v python3 >/dev/null 2>&1 || fail "python3 missing"

out=$(python3 -I "$helper" "$decision" 2>/dev/null) || fail "helper crashed"
[ -z "$out" ] || printf '%s\n' "$out"
exit 0
