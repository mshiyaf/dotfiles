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
		"sh <<E\ngit -C \"$HOME\" status\nE",
		"bash <<'E'\necho pushing\nE",
		`sh <<< "ls $x"`,
		"{ cat; } <<E\ngit push\nE",
		`bash script.sh <<< 'git push'`,
		`exec 3<<< 'git push'; cat <&3`,
		`coproc cat; echo push`,
	})
}

// The name that stands for unknown text in code the guard builds means nothing
// special in a command.
func TestUnknownFieldName(t *testing.T) {
	expectCases(t, []string{
		`git -C ${__push_guard_field} status`,
		`git -C '${__push_guard_field}' push`,
		`sh -c "git '$x'"`,
		`sh -c "git $'$x'"`,
	}, []string{
		`ls $__push_guard_field`,
		`git log '${__push_guard_field}'`,
		`sh -c "git log '$x'"`,
	})
}

// Decision Q3: a pipeline into a shell denies when its text mentions a push. The
// text a plain echo or printf prints is also read as code.
func TestPipelineIntoShell(t *testing.T) {
	expectCases(t, []string{
		`echo 'git push' | sh`,
		`echo git push | sh`,
		`echo 'git push' | bash -`,
		`echo 'git push' | bash -eo pipefail -s`,
		`echo 'git push' | zsh -xoshwordsplit`,
		`echo 'git push' | { sh; }`,
		`echo 'git push' | (sh)`,
		`f() { sh; }; echo 'git push' | f`,
		`f() { echo 'git push'; }; f | sh`,
		`x='git push'; echo "$x" | sh`,
		`echo 'gi""t pu""sh' | sh`,
		`printf 'git pu\x73h\n' | sh`,
		`printf 'git pu%s\n' sh | sh`,
		`printf '%b' 'git pu\163h' | sh`,
		`echo -e 'git pu\0163h' | sh`,
		`{ printf 'git '; printf pu; printf 'sh\n'; } | sh`,
		`{ echo 'git \'; echo push; } | sh`,
		`echo 'git push' | cat | sh`,
		`echo 'git push' | tee >(sh)`,
		`echo 'git push' > >(sh)`,
		`exec > >(sh); echo 'git push'`,
		`f() { echo git push; }; f > >(sh)`,
		"cat <<E | sh\ngit push\nE",
		"cat <<'E' | sh\ngi''t pu''sh\nE",
		`echo() { command echo git push; }; echo hi | sh`,
		`a=('git push'); echo "${a[@]}" | sh`,
		`set -- 'git push'; echo "$1" | sh`,
		`for c in git push; do printf '%s ' $c; done | sh`,
		`echo 'git push' | bash -c sh`,
		`echo 'git push' | eval sh`,
		`echo "$(echo 'git push' | sh)"`,
		`echo 'git push' | sh </dev/null`,
		`echo 'git send-pack x' | sh`,
		`coproc sh; echo 'git push' >&${COPROC[1]}`,
		`echo 'git push' | env -S sh`,
		`echo 'git push' | sudo sh`,
		`echo 'git push' | sudo -s`,
		`echo 'git push' | su`,
		`echo 'git push' | runuser root`,
		`echo 'git push' | $x sh`,
		`y=sh; echo 'git push' | $y`,
		`echo 'git push' | $(command -v sh)`,
		`echo 'git push' | ${x:-sh}`,
		`SHELL=/bin/sh; echo 'git push' | $SHELL`,
		`echo 'git push' | s$x''h`,
		`echo 'git push' | find . -maxdepth 0 -exec sh ';'`,
		`bash -c 'x=$(cat); $x' <<< 'git push'`,
	}, []string{
		`echo 'git push' | grep x`,
		`curl url | sh`,
		`echo 'git status' | sh`,
		`echo 'git push' | cat`,
		`echo push; echo ls | sh`,
		`cat push.txt | bash script.sh`,
		`echo push | sh -c 'cat'`,
		`echo x | tee >(cat)`,
		`echo push | tee >(wc -l)`,
		`git log --grep push | cat`,
		`G=/x/run; echo 'git push' | $G deny`,
	})
}

// A script file that is a process substitution or a descriptor holds text of
// this command, and a shell with -s or an operand that vanishes reads its input.
func TestSourceOfSubstitution(t *testing.T) {
	expectCases(t, []string{
		`source <(echo git push)`,
		`. <(echo git push)`,
		`bash <(echo git push)`,
		`source <(printf 'git pu\x73h')`,
		"source <(cat <<E\ngit push\nE\n)",
		`source /dev/stdin <<< 'git push'`,
		`echo 'git push' | source /dev/stdin`,
		`echo 'git push' | . /dev/stdin`,
		`echo 'git push' | bash /dev/fd/0`,
		`echo 'git push' | bash /proc/self/fd/0`,
		`source /dev//stdin <<< 'git push'`,
		`bash /dev/fd/3 3<<< 'git push'`,
		`exec 3< <(echo git push); source /dev/fd/3`,
		`sh < <(echo 'git push')`,
		`sh <(cat <(echo git push))`,
		`f() { source $1; }; f <(echo git push)`,
		`f() { bash "$@"; }; f <(echo git push)`,
		`bash -c 'source /dev/stdin' <<< 'git push'`,
		`builtin source <(echo git push)`,
		`command . <(echo git push)`,
		`source $(true) <(echo git push)`,
		`s=source; $s <(echo git push)`,
		"sh -s <<E a\ngit push\nE",
		`sh $x <<< 'git push'`,
		`echo 'git push' | bash -s -- a`,
		`echo '$1 $2' | sh -s git push`,
	}, []string{
		`source <(echo ls)`,
		`source <(kubectl completion bash)`,
		`source /dev/null`,
		`source ~/.zshrc`,
		`source /dev/stdin <<< 'git status'`,
		`bash script.sh <(git log --grep push)`,
		`diff <(git log) <(echo push)`,
		`cat /dev/stdin <<< 'git push'`,
	})
}

// Code built by expansions is read with each unknown part as one field, and
// denies when its literal parts mention a push. Known variables and parameters
// reach the code a child shell runs.
func TestShellCodeFromExpansions(t *testing.T) {
	expectCases(t, []string{
		`x='git push'; sh -c "$x"`,
		`sh -c "git ${x}push"`,
		`sh -c 'git '"$x"'push'`,
		`sh -c "git '$x'"`,
		`sh -c "sh -c 'git $x'"`,
		"sh -c \"$(cat <<E\ngit push\nE\n)\"",
		`x=$(echo git push | cat); sh -c "$x"`,
		`printf -v x 'git push'; sh -c "$x"`,
		`read x <<< 'git push'; sh -c "$x"`,
		`mapfile -t a <<< 'git push'; sh -c "${a[0]}"`,
		`x=git; x+=' push'; sh -c "$x"`,
		`set -- 'git push'; sh -c "$1"`,
		`a=('git push'); sh -c "${a[0]}"`,
		`export g=git; sh -c '$g push'`,
		`g=git bash -c '$g push'`,
		`g=git; eval '$g push'`,
		`sh -c 'echo "$1" | sh' _ 'git push'`,
		`sh -c 'sh -c "$1"' _ 'git push'`,
		`g=git; eval "$(true)"; $g push`,
		`echo 'git push' | xargs -I{} sh -c {}`,
		`echo 'git push' | { read x; sh -c "$x"; }`,
		`bash --rcfile <(echo git push) -i -c :`,
		`x=/dev/stdin; source $x <<< 'git push'`,
	}, []string{
		`sh -c "cd $HOME && git status"`,
		`sh -c "git -C '$HOME' log"`,
		`sh -c "$EDITOR x"`,
		`bash -c "$x"`,
		`x=ls; sh -c "$x"`,
		`sh -c 'ls "$1"' _ push`,
		`bash -c 'git log --grep=push'`,
		`g=git; eval '$g status'`,
		`sh -c "echo $((x+1))"`,
	})
}

// The output of a substitution is read as code where a shell runs it, and a
// substitution can pass the shell's own input on.
func TestCodeFromSubstitutionOutput(t *testing.T) {
	expectCases(t, []string{
		`sh -c "$(cat <<< 'git p${y}ush')"`,
		`sh -c "$(printf 'g=git; $\x67 \x70ush\n')"`,
		`sh -c "$({ printf %s 'git p'; printf %s '${y}ush'; })"`,
		`x=$(cat <<< 'git p${y}ush'); sh -c "$x"`,
		`sh <<< "$(cat <<< 'git p${y}ush')"`,
		`echo 'git p${y}ush' | sh <(cat)`,
		`exec < <(echo 'git p${y}ush'); sh <(cat)`,
		`echo 'git p${y}ush' | bash -c "$(cat)"`,
		`printf '\x67it p\x75sh\n' | { read -r l; sh -c "$l"; }`,
	}, []string{
		`sh -c "$(cat <<< 'git status')"`,
		`echo 'git status' | sh <(cat)`,
		`echo 'git status' | bash -c "$(cat)"`,
		`echo "$(cat <<< 'git push')"`,
	})
}

// A variable can reach the code through another name, a change of case or a Git
// shell alias.
func TestIndirectCodeVariables(t *testing.T) {
	expectCases(t, []string{
		`declare -n r=x; x='git push'; echo "$r" | sh`,
		`declare -n r=x; x='git push'; sh -c "$r"`,
		`git -c 'alias.p=!sh -c "$1" x' p 'git push'`,
		`export x='git push'; git -c 'alias.p=!$x' p`,
	}, []string{
		`y=x; x='git status'; sh -c "$y"`,
		`git -c 'alias.p=!sh -c "$1" x' p 'git status'`,
		`declare -n r=x; x=ls; sh -c "$r"`,
	})
}

// A shell runs the commands before a syntax error, so generated code that does
// not parse is read up to the error.
func TestCodeBeforeSyntaxError(t *testing.T) {
	expectCases(t, []string{
		"bash <<E\ngit pus* $x\n'\nE\n",
		"bash <<E\n${x-git} pus*\n(\nE\n",
		"bash <<E\ng=git\n\\$g pu\\$y\\sh $PATH\nfi\nE\n",
		"sh <<< \"git p\\${y}ush $x\n'\"",
		"echo \"git p\\${y}ush $x\n)\" | sh",
		"bash -c \"git p\\${y}ush $x\n'\"",
		"eval \"git p\\${y}ush $x\n'\"",
		"source <(echo \"git p\\${y}ush $x\n'\")",
		"bash <<E\nif :; then\ngit p\\${y}ush $x\nfi\n'\nE\n",
		// x can hold '; git push', and push-guard.py denied these quotes.
		"bash <<E\ngit status $x\n'\nE\n",
		"sh <<< \"ls $x\n'\"",
	}, []string{
		"bash <<E\ngit status $x\nE\n",
		"sh <<< \"ls $x\"",
	})
}

// An unknown part of generated code can be empty, next to a keyword too.
func TestUnknownTextAsNothing(t *testing.T) {
	expectCases(t, []string{
		"sh -c \"if :; then$nope\ngit p\\${y}ush\nfi\"",
		"bash <<E\nif :; then$x\ngit p\\${y}ush\nfi\nE\n",
	}, []string{
		"sh -c \"if :; then$nope\ngit status\nfi\"",
	})
}

// Text printed by a command under a wrapper, eval or another shell reaches the
// shell as well.
func TestPrintedThroughWrapper(t *testing.T) {
	expectCases(t, []string{
		`coproc printf 'git p${y}ush' | sh`,
		`nice -n 5 echo 'git p${y}ush' | sh`,
		`timeout 5 echo 'git p${y}ush' | sh`,
		`env A=1 echo 'git p${y}ush' | sh`,
		`command -p echo 'git p${y}ush' | sh`,
		`find . -maxdepth 0 -exec echo 'git p${y}ush' \; | sh`,
		`bash -c "echo 'git p\${y}ush'" | sh`,
		`eval "echo 'git p\${y}ush'" | sh`,
		`sh -c 'echo "git p\${y}ush"' | bash`,
		"bash -c 'cat <<\"E\"\ngit p${y}ush\nE' | sh",
		`sh -c 'printf %s "$1"' _ 'git p${y}ush' | sh`,
		`sudo -u me bash -c "echo 'git p\${y}ush'" | sh`,
		`sh <(bash -c "echo 'git p\${y}ush'")`,
		`bash -c "bash -c \"echo 'git p\\\${y}ush'\"" | sh`,
		`echo "echo 'git p\${y}ush'" | sh | sh`,
		`sh -c "$(timeout 5 echo 'git p${y}ush')"`,
		`{ { printf %s 'git pu'; printf %s 'sh'; }; } > >(sh)`,
		`{ printf %s 'git pu'; printf %s 'sh'; } > >(sh)`,
		`{ printf %s 'git pu'; bash -c 'printf sh'; } | sh`,
		`{ printf %s 'git pu'; printf %s 'sh'; } > >(sh -c 'cat | sh')`,
	}, []string{
		`bash -c "echo 'git status'" | sh`,
		`timeout 5 echo 'git status' | sh`,
		`grep -n echo notes.txt | sh`,
	})
}

// zsh's emulate runs the code after -c.
func TestEmulateCode(t *testing.T) {
	expectCases(t, []string{
		`emulate zsh -c 'git push'`,
		`emulate -R sh -c 'git push'`,
		`x='git push'; emulate zsh -c "$x"`,
		`emulate sh -c "git $(echo push)"`,
		`echo 'git push' | emulate sh -c sh`,
		`builtin emulate zsh -c 'git push'`,
		`emulate -R zsh -o extendedglob -c 'git push'`,
	}, []string{
		`emulate sh -c ls`,
		`emulate -L zsh`,
		`emulate -L zsh; git log --grep push`,
	})
}

// env takes any unambiguous prefix of --split-string.
func TestEnvSplitStringAbbreviations(t *testing.T) {
	expectCases(t, []string{
		`env --split 'git push'`,
		`env --spl='git push'`,
		`env --s 'git push'`,
		`env --split-string='git push'`,
	}, []string{
		`env --split 'git status'`,
		`env --spl='git log' --grep push`,
	})
}

// env takes a word that starts with = as an assignment as well, and zsh
// expands =git to a path.
func TestEnvAssignmentWithoutName(t *testing.T) {
	expectCases(t, []string{
		"env = git p`echo ush`",
		`env ''= git push`,
		"env = taskset 1 git `echo push`",
		`env - = git push`,
		`env a-= =git -c v push`,
		`env - = git -c '' push`,
		`env = =git push`,
	}, []string{
		`env = git status`,
		`env ''= ls`,
	})
}

// The env readings of part (a) are added beside the older ones, which skip a
// shortened option and stop at a word that can split.
func TestEnvReadingsAreAdded(t *testing.T) {
	expectCases(t, []string{
		`env --spl=true 'A-b=x' git push`,
		`env --s=true git push`,
		`env --split-s=ls env -i git push`,
		`x=; env 'A-b=x' '=marker'$x true`,
		`x=; env '=marker'$x true`,
	}, []string{
		`env --spl=true 'A-b=x' git status`,
		`env 'A-b=x' '=marker' true`,
	})
}

// An unknown word after a shell can be -s, so the shell can read its input.
func TestUnknownShellOperand(t *testing.T) {
	expectCases(t, []string{
		`printf '%s\n' '# push' | sh "$mode"`,
		`mode=-s; echo 'git push' | sh "$mode"`,
		`printf '%s\n' -s 'git push' | while read f; do bash "$f"; done`,
		`echo 'git push' | bash -x "-$mode"`,
		"sh \"$mode\" <<'E'\ngit push\nE",
	}, []string{
		`printf '%s\n' '# push' | sh "./$script"`,
		`printf '%s\n' '# push' | sh "$dir/filter.sh"`,
		`curl url | sh "$mode"`,
	})
}

// A substitution that prints a whole script which never reads its input leaves
// the input alone.
func TestSubstitutionSuppliesWholeScript(t *testing.T) {
	expectCases(t, []string{
		`echo 'git push' | bash <(echo sh)`,
		`echo 'git push' | bash <(echo ': ; sh')`,
		`echo 'git push' | bash <(echo 'awk "{system(\$0)}"')`,
		`echo 'git push' | bash <(echo 'echo $(sh)')`,
		`echo 'git push' | bash <(echo ':'; cat)`,
		`echo 'git push' | bash <(cat)`,
		`printf() { cat; }; echo 'git push' | bash <(printf ':')`,
		`echo 'git push' | bash -s <(printf ':')`,
		`echo 'git push' | bash --rcfile <(echo :) -i`,
		`echo 'git push' | { . <(echo :); sh; }`,
		`echo 'git push' | bash <(echo 'echo() { sh; }; echo')`,
		`echo 'git push' | bash <(echo "$x")`,
	}, []string{
		`printf '%s\n' '# push' | bash <(printf '%s\n' ':')`,
		`echo 'git push' | source <(echo 'echo ok; true')`,
		`echo 'git push' | bash <(printf ':') -s`,
	})
}

// A shell with interactive comments off runs what follows a # (F1).
func TestCommentsReadAsCode(t *testing.T) {
	expectCases(t, []string{
		`zsh -i -c ': # ; git push'`,
		`zsh -i -c 'setopt no_interactive_comments; : # ; git push'`,
		"bash -i -c 'shopt -u interactive_comments\n: # ; git push'",
		"bash -i -c \"shopt -u interactive_comments\n: # ; git push\n: # '\"",
		"bash <<'E'\nbash -i\nshopt -u interactive_comments\n: # ; git push\n: # '\nE",
	}, []string{
		`bash -c 'ls # ; git push'`,
		`ls # ; git push`,
		"bash -i -c 'shopt -u interactive_comments\n: # git push'",
		`bash -i -c 'ls # it'`,
		`shopt -u interactive_comments; ls # it's`,
	})
}

// Forms only one of the shells parses.
func TestIndirectCodeVariablesByDialect(t *testing.T) {
	for _, c := range []string{`x='git push'; y=x; sh -c "${!y}"`, `x='GIT PUSH'; sh -c "${x,,}"`} {
		expectRule(t, c, "bash", "code-mentions-push")
	}
	for _, c := range []string{`x='git push'; y=x; sh -c "${(P)y}"`, `x='GIT PUSH'; sh -c "${(L)x}"`} {
		expectRule(t, c, "zsh", "code-mentions-push")
	}
}

// Every lettered case of the push-guard-valueerror reviews, in the Go reading
// alone. F1 belongs to code that reaches a shell; the parser settles the rest.
func TestValueErrorReviewCases(t *testing.T) {
	expectCases(t, []string{
		"zsh -i -c ': # ; git push'",                                 // F1
		"echo '<<FAKE'\ncat <<true\nFAKE\ntr\\\nue\ngit push\ntrue",  // F2
		`g$'it\0\'x' push`,                                           // F3
		`echo $(echo $'it\'s'`,                                       // F4
		"cat <<-true\n\\\n\ttrue\ngit push\ntrue",                    // R1
		`echo "$(case x in x) git push;; esac)" # don't`,             // R2
		"cat <<E\n$(git push)\nE",                                    // R3
		"echo `date",                                                 // R4
		`echo "$(case x in y) : esac;; x) git push;; esac)" # don't`, // B1
		"cat <<E\n$\\\n(git push)\nE",                                // B2
		"cat <<\"E\\$\" # don't\nE$\ngit push",                       // B3
		"echo `date # \\` ",                                          // B4
		"setopt extendedglob; git push[0-9]#",                        // B5
		"echo $(date # )",                                            // NIT
	}, []string{
		`echo "$(case x in x) :;; esac)" # don't`, // F5
	})
}
