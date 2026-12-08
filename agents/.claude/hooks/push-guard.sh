#!/usr/bin/env bash
#
# Hook entry point: ask (Claude Code) or deny (Codex, workers run --yolo) before
# any spelling of `git push`.
# Usage: push-guard.sh [ask|deny] [--dialect bash|zsh|both]   (defaults: ask, both)
#
# When the Go binary has been built (`make push-guard`), this script execs it
# with --helper=<push-guard.py beside this script, as invoked>, then its own
# arguments, and untouched stdin; the binary runs that push-guard.py as a child
# (denying with "helper missing" when it is not there), adds its own reading (a
# real shell parser) and denies if either denies or fails, within a 3 s budget. See push-guard-go/hook.go and
# docs/push-guard-parser.md. The binary is found beside this script's real path,
# so the stowed symlink in ~/.claude/hooks finds it in the repo checkout.
#
# Only a binary that does not exist falls back to the Python guard alone, which
# runs exactly as before the Go reading: push-guard.py (shlex tokenizer, see its
# header), failing closed if python3 is missing or the helper crashes. A binary
# that is there but cannot run (not an executable ELF file, or its exec fails),
# or a path that cannot be looked up, denies.
# The first argument must be exactly ask or deny (none means ask); anything else
# denies. The other arguments are checked by the binary.
# One stowed copy (~/.claude/hooks/) serves Claude, Codex and Pi.
set -u

decision=${1-ask}
fail() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"push guard: could not check this command (%s) - stopping to stay safe"}}\n' "$decision" "$1"
	exit 0
}
case "$decision" in
ask | deny) ;;
*)
	decision=deny
	fail "unknown arguments"
	;;
esac

# The binary's place comes only from this script's real path: no PATH lookup
# and no other location. readlink comes from the system's default PATH.
real=$(command -p readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null) && [ -n "$real" ] ||
	fail "could not find the hook's real path"
go=${real%/*}/push-guard-go/bin/push-guard
helper="${BASH_SOURCE[0]%/*}/push-guard.py"
if [ -f "$go" ] && [ -x "$go" ]; then
	# Only an ELF file is exec'd: bash runs any other executable file as a
	# script, and an empty one would exit 0 with no output, an allow. The magic
	# is read byte by byte (C locale) in a subshell.
	magic=$(
		LC_ALL=C
		IFS= read -r -N 4 m <"$go" 2>/dev/null
		printf '%s' "${m-}"
	)
	[ "$magic" = $'\x7fELF' ] || fail "go reading not runnable"
	# A failed exec returns here instead of exiting the shell with no output.
	shopt -s execfail
	exec "$go" --helper="$helper" "$@"
	fail "go reading not runnable"
fi
# Not runnable: fall back only if some part of the path does not exist (ENOENT)
# under a directory that can be searched. A part that exists but is not a
# directory, a directory that cannot be searched, a binary that exists but is
# not a runnable regular file, or any other lookup error denies.
# `[ -e ]` is false on any stat error (EIO, ENAMETOOLONG ...), so the reason is
# read from bash's own message for an open of the part, in the C locale, where
# strerror(ENOENT) is "No such file or directory".
lookup_error() {
	(
		exec 2>&1
		LC_ALL=C
		: <"$1"
	)
}
p=${real%/*}
missing=
for name in push-guard-go bin push-guard; do
	[ -d "$p" ] && [ -x "$p" ] || fail "go reading not reachable"
	p=$p/$name
	if ! [ -e "$p" ] && ! [ -L "$p" ]; then
		case $(lookup_error "$p") in
		*': No such file or directory') ;;
		*) fail "go reading not reachable" ;;
		esac
		missing=1
		break
	fi
done
[ -n "$missing" ] || fail "go reading not runnable"

# The Python guard alone, as before the Go reading.
[ -f "$helper" ] || fail "helper missing"
# Prefer the system Python: a python3 found on PATH may be a version-manager shim
# (mise), which costs about 35 ms per call.
python=/usr/bin/python3
if [ ! -x "$python" ]; then
	python=$(command -v python3 2>/dev/null) || fail "python3 missing"
fi

out=$("$python" -I "$helper" "$decision" 2>/dev/null) || fail "helper crashed"
[ -z "$out" ] || printf '%s\n' "$out"
exit 0
