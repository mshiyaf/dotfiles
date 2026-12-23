#!/usr/bin/env bash
#
# Hook entry point: ask (Claude Code) or deny (Codex, workers run --yolo) before
# any spelling of `git push`.
# Usage: push-guard.sh [ask|deny] [--dialect bash|zsh|both] [--client commandcode]
# (defaults: ask, both, no client)
#
# When the Go binary has been built (`make push-guard`), this script execs it
# with --helper=<push-guard.py beside this script, as invoked>, then its own
# arguments, and untouched stdin; the binary runs that push-guard.py as a child
# (denying with "helper missing" when it is not there), adds its own reading (a
# real shell parser) and denies if either denies or fails, within a 3 s budget.
# See push-guard-go/hook.go and docs/push-guard-parser.md. The binary is found
# beside this script's real path (readlink -f), so the stowed symlink in
# ~/.claude/hooks finds it in the repo checkout.
#
# Only a binary that does not exist falls back to the Python guard alone, which
# runs exactly as before the Go reading: push-guard.py (shlex tokenizer, see its
# header), failing closed if python3 is missing or the helper crashes. A binary
# that is there but cannot run (not an executable ELF file, or its exec fails),
# or a path that cannot be looked up (any error but ENOENT), denies. Without
# readlink the real path is unknown: Python alone, as the old wrapper, unless
# push-guard-go/bin/push-guard is beside the invoked script (or cannot be looked
# up), which denies.
# The first argument must be exactly ask or deny (none means ask), the others
# only --dialect bash|zsh|both and --client commandcode; anything else denies,
# with or without the binary. --client commandcode (Command Code's hook) makes both
# readings also check that agent's `args` and key aliases, and an allow is then
# one JSON line instead of no output.
# Known limit: the path lookups here run before the binary's time budget, so a
# hung filesystem (a stalled automount) can stall the hook until the agent's own
# timeout (Pi: 5 s), as the old wrapper's python3 lookup could.
# Trust: the guard trusts its own folder, as push-guard.py always has. The ELF
# check and the exec open the binary separately, and any ELF file there (even
# /usr/bin/true, which allows everything) is run; anything that can write there
# can already edit push-guard.py or the hook settings.
# One stowed copy (~/.claude/hooks/) serves Claude, Codex and Pi.
set -u

decision=${1-ask}
fail() {
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"push guard: could not check this command (%s) - stopping to stay safe"}}\n' "$decision" "$1"
	exit 0
}
bad_args() {
	decision=deny
	fail "unknown arguments"
}
case "$decision" in
ask | deny) ;;
*) bad_args ;;
esac
# The other arguments: only --dialect bash|zsh|both and --client commandcode (or
# either with =), as the binary accepts. Checked here too, so the Python-alone fallback denies what the
# binary would (a test-only --go-only included).
client=()
i=2
while [ "$i" -le "$#" ]; do
	case ${!i} in
	--dialect)
		i=$((i + 1))
		[ "$i" -le "$#" ] || bad_args
		dialect=${!i}
		;;
	--dialect=*) dialect=${!i#--dialect=} ;;
	--client)
		i=$((i + 1))
		[ "$i" -le "$#" ] && [ "${!i}" = commandcode ] || bad_args
		client=(--client=commandcode)
		i=$((i + 1))
		continue
		;;
	--client=commandcode)
		client=(--client=commandcode)
		i=$((i + 1))
		continue
		;;
	*) bad_args ;;
	esac
	case $dialect in
	bash | zsh | both) ;;
	*) bad_args ;;
	esac
	i=$((i + 1))
done

helper="${BASH_SOURCE[0]%/*}/push-guard.py"

# absent PATH: true only if PATH does not exist (ENOENT), not even as a dangling
# symlink. `[ -e ]` is false on any stat error (EIO, ENAMETOOLONG ...), so the
# reason is read from bash's own message for an open of PATH, in the C locale,
# where strerror(ENOENT) is "No such file or directory".
absent() {
	[ -e "$1" ] || [ -L "$1" ] && return 1
	case $(
		exec 2>&1
		LC_ALL=C
		: <"$1"
	) in
	*': No such file or directory') return 0 ;;
	*) fail "go reading not reachable" ;;
	esac
}

# run_go: exec the binary if it is there, return if it does not exist, deny
# otherwise. Its place comes only from this script's real path: no PATH lookup
# and no other location.
run_go() {
	local go=$1/push-guard-go/bin/push-guard p=$1 name
	if [ -f "$go" ] && [ -x "$go" ]; then
		# Only an ELF file is exec'd: bash runs any other executable file as a
		# script, and an empty one would exit 0 with no output, an allow. The
		# magic is read byte by byte (C locale) in a subshell.
		local magic
		magic=$(
			LC_ALL=C
			IFS= read -r -N 4 m <"$go" 2>/dev/null
			printf '%s' "${m-}"
		)
		[ "$magic" = $'\x7fELF' ] || fail "go reading not runnable"
		# A failed exec returns here instead of exiting the shell with no output.
		shopt -s execfail
		exec "$go" --helper="$helper" ${args[@]+"${args[@]}"}
		fail "go reading not runnable"
	fi
	# Not runnable: fall back only if some part of the path does not exist
	# (ENOENT) under a directory that can be searched. A part that exists but is
	# not a directory, a directory that cannot be searched, a binary that exists
	# but is not a runnable regular file, or any other lookup error denies.
	for name in push-guard-go bin push-guard; do
		[ -d "$p" ] && [ -x "$p" ] || fail "go reading not reachable"
		p=$p/$name
		absent "$p" && return
	done
	fail "go reading not runnable"
}

# readlink comes from the system's default PATH. Without it (or if it fails) the
# hook runs as the old wrapper did, with the Python guard beside the invoked
# script, unless a Go binary is there: then it is known to exist but cannot be
# reached through the real path, and that denies. Only the binary's path decides,
# so a fresh checkout (Go source, nothing built) runs Python alone.
args=("$@")
if real=$(command -p readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null) && [ -n "$real" ]; then
	run_go "${real%/*}"
else
	absent "${BASH_SOURCE[0]%/*}/push-guard-go/bin/push-guard" || fail "could not find the hook's real path"
fi

# The Python guard alone, as before the Go reading.
[ -f "$helper" ] || fail "helper missing"
# Prefer the system Python: a python3 found on PATH may be a version-manager shim
# (mise), which costs about 35 ms per call.
python=/usr/bin/python3
if [ ! -x "$python" ]; then
	python=$(command -v python3 2>/dev/null) || fail "python3 missing"
fi

out=$("$python" -I "$helper" "$decision" ${client[@]+"${client[@]}"} 2>/dev/null) || fail "helper crashed"
[ -z "$out" ] || printf '%s\n' "$out"
exit 0
