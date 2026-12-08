#!/usr/bin/env bash
#
# Hook entry point: ask (Claude Code) or deny (Codex, workers run --yolo) before
# any spelling of `git push`.
# Usage: push-guard.sh [ask|deny] [--dialect bash|zsh|both]   (defaults: ask, both)
#
# Two readings decide, and either one denying is enough (union):
# - push-guard.py beside this file (shlex tokenizer, see its header);
# - the Go reading (push-guard-go/, a real shell parser), when its binary has been
#   built with `make push-guard`. It is found beside this script's real path, so
#   the stowed symlink in ~/.claude/hooks finds the binary in the repo checkout.
#   --dialect names the agent's shell, parsed strictly; see docs/push-guard-parser.md.
# A missing Go binary means the Python reading alone, exactly as before.
# This wrapper fails closed: if python3 is missing, either reading crashes, times
# out or prints invalid output, it prints the chosen decision itself, with no jq.
# Disagreements between the readings go to a local shadow log written by the Go
# binary (~/.local/state/push-guard/disagree.jsonl).
# One stowed copy (~/.claude/hooks/) serves Claude, Codex and Pi.
set -u

# The mode comes only from the first argument (anything but ask or deny means
# deny); the rest may only be --dialect, and anything else unknown denies.
decision=${1:-ask}
case "$decision" in ask | deny) ;; *) decision=deny ;; esac
[ $# -eq 0 ] || shift
dialect=both
bad_args=""
while [ $# -gt 0 ]; do
	case "$1" in
	--dialect=*) dialect=${1#--dialect=} ;;
	--dialect)
		if [ $# -ge 2 ]; then
			dialect=$2
			shift
		else
			bad_args=1
		fi
		;;
	*) bad_args=1 ;;
	esac
	shift
done
case "$dialect" in bash | zsh | both) ;; *) bad_args=1 ;; esac
[ -z "$bad_args" ] || decision=deny

fail() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"push guard: could not check this command (%s) - stopping to stay safe"}}\n' "$decision" "$1"
	exit 0
}

[ -z "$bad_args" ] || fail "unknown arguments"

dir=${BASH_SOURCE[0]%/*}
helper="$dir/push-guard.py"
[ -f "$helper" ] || fail "helper missing"
# Prefer the system Python: a python3 found on PATH may be a version-manager shim
# (mise), which costs about 35 ms per call. The Python reading is mandatory, so
# no environment variable can name another interpreter.
python=/usr/bin/python3
if [ ! -x "$python" ]; then
	python=$(command -v python3 2>/dev/null) || fail "python3 missing"
fi

# Both readings get the payload's exact bytes from a private temp file: $(cat)
# would drop NUL bytes and could turn an invalid payload into a valid one.
tmp=$(mktemp "${TMPDIR:-/tmp}/push-guard.XXXXXX" 2>/dev/null) || fail "no temp file"
trap 'rm -f -- "$tmp"' EXIT
cat >"$tmp" || fail "could not read the payload"
py_out=$("$python" -I "$helper" "$decision" <"$tmp" 2>/dev/null)
py_status=$?

# The Go reading. PUSH_GUARD_BIN overrides the path (tests); since the union can
# only add denials, pointing it elsewhere can never allow what Python denies.
real=$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null) || real=${BASH_SOURCE[0]}
bin=${PUSH_GUARD_BIN-${real%/*}/push-guard-go/bin/push-guard}
go_out=allow
go_fail=""
# Only a missing binary falls back to Python alone; one that is there but cannot
# run (no execute bit, a directory, a dangling link) is a failure and denies.
if [ -n "$bin" ] && { [ -e "$bin" ] || [ -L "$bin" ]; } && { [ ! -f "$bin" ] || [ ! -x "$bin" ]; }; then
	go_fail="go reading not runnable"
elif [ -n "$bin" ] && [ -e "$bin" ]; then
	if [ $py_status -ne 0 ] || [[ "$py_out" == *"could not check"* ]]; then
		py_verdict=error
	elif [ -n "$py_out" ]; then
		py_verdict=push
	else
		py_verdict=allow
	fi
	timeout=()
	command -v timeout >/dev/null 2>&1 && timeout=(timeout 5)
	# The trailing "/status" keeps the output's exact bytes: $(...) alone would
	# drop trailing newlines.
	go_out=$(${timeout[@]+"${timeout[@]}"} "$bin" --decision "$decision" --dialect "$dialect" --python "$py_verdict" <"$tmp" 2>/dev/null; printf '/%d' "$?")
	go_status=${go_out##*/}
	go_out=${go_out%/*}
	if [ "$go_status" -eq 124 ]; then
		go_fail="go reading timed out"
	elif [ "$go_status" -ne 0 ]; then
		go_fail="go reading crashed"
	elif [ "$go_out" = $'allow\n' ]; then
		go_out=allow
	else
		# Anything but "allow" or exactly one decision line, in main.go's shape and
		# with the mode asked for, denies.
		json_re='^\{"hookSpecificOutput":\{"hookEventName":"PreToolUse","permissionDecision":"'"$decision"'","permissionDecisionReason":"([^"\\[:cntrl:]]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"\}\}$'
		body=${go_out%$'\n'}
		if [ "$body"$'\n' = "$go_out" ] && [[ $body =~ $json_re ]]; then
			go_out=$body
		else
			go_fail="go reading printed invalid output"
		fi
	fi
fi

[ $py_status -eq 0 ] || fail "helper crashed"
if [ -n "$py_out" ]; then
	printf '%s\n' "$py_out"
	exit 0
fi
[ -z "$go_fail" ] || fail "$go_fail"
[ "$go_out" = allow ] || printf '%s\n' "$go_out"
exit 0
