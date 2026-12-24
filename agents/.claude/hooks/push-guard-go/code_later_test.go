package main

import "testing"

// Code that runs later or elsewhere (docs/push-guard-parser.md, "Phase 3b
// status"). The oracle confirmed a push for the deny cases it can run; it does
// not run pagers, editors, git svn or git flow, and has no real remote host.

// trap runs its first operand when the signal arrives or the shell ends.
func TestTrapCode(t *testing.T) {
	expectCases(t, []string{
		`trap 'git push' EXIT`,
		`trap 'git push' 0`,
		`trap -- 'git push' EXIT`,
		`trap "git push" DEBUG; true`,
		`trap 'git push' ERR; false`,
		`f() { trap 'git push' RETURN; }; f`,
		`builtin trap 'git push' EXIT`,
		`trap 'echo; git push' INT TERM`,
		`bash -c "trap 'git push' EXIT"`,
		`trap 'git p"ush"' 0`,
		`x='git push'; trap "$x" EXIT`,
		`x='git push'; trap $y "$x" EXIT`,
		`trap "$(echo git push)" 0`,
		`trap "$(printf '%s' 'git push' | cat)" 0`,
		`g=git; trap '$g push' 0`,
		`f() { git "$@"; }; f status; trap 'f push' EXIT`,
		`trap "trap 'git push' EXIT" EXIT`,
	}, []string{
		`trap 'rm -rf "$tmp"' EXIT; git status`,
		`tmp=$(mktemp -d); trap "rm -rf $tmp" EXIT`,
		`trap - EXIT; echo git push`,
		`trap -p EXIT; echo git push`,
		`trap '' INT; echo git push`,
		`trap 'echo git push' EXIT`,
	})
}
