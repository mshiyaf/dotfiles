package main

import "testing"

// Text that reaches a shell as code (docs/push-guard-parser.md, "Phase 3a
// status"). The oracle confirmed a push for the cases in the deny lists, except
// sudo -s, coproc without a wait, a single-quoted unknown and zsh -i -c.

func expectCases(t *testing.T, deny, allow []string) {
	t.Helper()
	for _, c := range deny {
		expectDeny(t, c)
	}
	for _, d := range allDialects {
		for _, c := range allow {
			expectRule(t, c, d, "")
		}
	}
}

// A here-document or here-string is read with its expansions, also when an
// enclosing command, an earlier exec or a coprocess hands it to the shell.
func TestHeredocCodeWithExpansions(t *testing.T) {
	expectCases(t, []string{
		`sh <<< "git $(echo push)"`,
		"x=push; sh <<E\ngit $x\nE",
		"x=sh; sh <<E\ngit pu$x\nE",
		"g=git; sh <<E\n$g push\nE",
		"sh <<E\n$(echo git) push\nE",
		"sh <<E\n$(echo 'git push')\nE",
		"sh <<E\ngit push $x\nE | cat",
		"bash <<E\necho \\$(git push) $x\nE",
		"{ sh; } <<E\ngit push\nE",
		`(sh) <<< 'git push'`,
		`case x in x) sh;; esac <<< 'git push'`,
		`for i in 1; do sh; done <<< 'git push'`,
		`if sh; then :; fi <<< 'git push'`,
		`f() { sh; }; f <<< 'git push'`,
		`f() { sh; } <<< 'git push'; f`,
		"while read x; do sh; done <<E\na\ngit push\nE",
		`exec <<< 'git push'; sh`,
		`exec 3<<< 'git push'; sh <&3`,
		`sh -c 'sh' <<< 'git push'`,
		`sh -c 'cat | sh' <<< 'git push'`,
		`su <<< 'git push'`,
		"bash -c 'coproc sh <<E\ngit push\nE'",
	}, []string{
		"sh <<E\necho $HOME\ngit status\nE",
		"sh <<E\ngit -C $HOME status\nE",
		"bash <<'E'\necho pushing\nE",
		`sh <<< "ls $x"`,
		"{ cat; } <<E\ngit push\nE",
		`bash script.sh <<< 'git push'`,
		`exec 3<<< 'git push'; cat <&3`,
		`coproc cat; echo push`,
	})
}

// The name that stands for unknown text in code the guard builds is not
// available to a command.
func TestReservedUnknownName(t *testing.T) {
	expectCases(t, []string{
		`git -C ${__push_guard_field} status`,
		`ls $__push_guard_field`,
		`bash -c 'ls $__push_guard_field'`,
	}, []string{
		`ls $__push_guard`,
	})
}
