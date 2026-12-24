package main

import (
	"fmt"
	"strings"
	"testing"
)

// zsh forms (docs/push-guard-parser.md, "Phase 3c status"). The oracle
// confirmed a push for the deny cases, except where a comment says otherwise.

// expectZshAllow checks commands that only zsh can parse: zsh allows them, and
// the bash reading refuses them as text it cannot parse.
func expectZshAllow(t *testing.T, cmds ...string) {
	t.Helper()
	for _, c := range cmds {
		expectRule(t, c, "zsh", "")
		expectRule(t, c, "bash", "parse-error")
		expectRule(t, c, "both", "parse-error")
	}
}

// expectZshCases checks commands that push in zsh only: the zsh and both
// readings deny them, and every reading allows the allow cases.
func expectZshCases(t *testing.T, deny, allow []string) {
	t.Helper()
	for _, c := range deny {
		for _, d := range []string{"zsh", "both"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	expectCases(t, nil, allow)
}

// Glob qualifiers can run code for each file that matches.
func TestGlobQualifierCode(t *testing.T) {
	expectCases(t, []string{
		`ls *(e:'git push':)`,
		`ls *(e:git\ push:)`,
		`ls *(e:"git push":)`,
		`ls *(e['git push'])`,
		`ls *(e{git push})`,
		`ls *(.e:'git push':)`,
		`ls *(.Ne:'reply=(a); git push':)`,
		`ls *(L-1om[1,3]e:'git push':)`,
		`ls *(N,e:'git push':)`,
		`setopt extendedglob; ls *(#qe:'git push':)`,
		`ls *(oe:'git push':)`,
		`ls *(e:'g=git; $g push':)`,
		`x='git push'; ls *(e:$x:)`,
		`x='git push'; ls *(e:'eval $x':)`,
		`for i in *(e:'git push':); do :; done`,
		`a=(*(e:'git push':))`,
		`setopt extendedglob; [[ -n *(#qe:'git push':) ]]`,
		`echo x > *(e:'git push':)`,
		`zsh -c "ls *(e:'git push':)"`,
		`p='*(e:git push:)'; ls $~p`,
		`p='*(e:git push:)'; ls ${~p}`,
		`setopt globsubst; p='*(e:git push:)'; ls $p`,
		`p="*(e:'git push':)"; eval "ls $p"`,
	}, []string{
		`ls *(.om[1])`,
		`ls *(e:'[[ -s $REPLY ]]':)`,
		`ls *(e:'echo git push':)`,
		`ls *(N/) push`,
		`print -l *(P:git:) push`,
		`p="*(e:'git push':)"; echo "$p"`,
		`p="*(e:'git push':)"; ls $~p`,
	})
}

// ${(e)x} expands the value again, and prompts expand theirs. Any mention of a
// push in the first asks (the mention rule), even where only $(...) would run.
func TestValuesExpandedAgain(t *testing.T) {
	expectCases(t, []string{
		`x='$(git push)'; echo ${(e)x}`,
		"x='`git push`'; echo ${(e)x}",
		`x='$(git push)'; echo ${(ej:,:)x}`,
		`x='$(git push)'; y=${(e)x}`,
		`echo ${(e):-'$(git push)'}`,
		`echo "${(e):-\$(git push)}"`,
		`x='$(git'; y=' push)'; echo ${(e):-$x$y}`,
		`x='$(g=git; $g pu""sh)'; echo ${(e)x}`,
		`x='$(git push)'; echo ${${(e)x}:t}`,
		`setopt promptsubst; x='$(git push)'; echo ${(%%)x}`,
		`setopt promptsubst; x='$(git push)'; print -P $x`,
		`setopt promptsubst; print -P '$(git push)'`,
		`setopt promptsubst; print -nP -- '$(git push)'`,
	}, []string{
		`print -P '%F{red}git push%f'`,
		`print '$(git push)'`,
	})
	expectZshAllow(t,
		`x='$(git status)'; echo ${(e)x}`,
		`x='$(git push)'; echo ${(q)x}`,
		`x='$(git push)'; echo ${(s:e:)x}`,
	)
	// No shell pushes here.
	expectDeny(t, `x="git push"; echo ${(e)x}`)
}

// Expansions that change or split a value the guard knows.
func TestChangedValues(t *testing.T) {
	expectCases(t, []string{
		`x='git push'; $=x`,
		`x='git push'; ${=x}`,
		`x='git push'; ${(z)x}`,
		`x='git push'; ${(s: :)x}`,
		`x='git,push'; ${(s:,:)x}`,
		`x='git,push'; "${(@s:,:)x}"`,
		`x='git<push'; ${(s[<])x}`,
		`x=$'git\npush'; ${(f)x}`,
		`x='git:push'; ${(@s/:/)x}`,
		`x='git push'; y=x; ${=${(P)y}}`,
		`x=git; y=x; ${(P)y} push`,
		`x=git; y=x; ${!y} push`,
		`x='gi[t]'; $~x push`,
		`${${:-git}} push`,
		`${=${:-git push}}`,
		`${=:-git push}`,
		`${(L):-GIT} push`,
		`x=GIT; ${(L)x} push`,
		`x=GIT; ${x:l} push`,
		`x=GIT; ${x,,} push`,
		`x=GIT; $x:l push`,
		`x=a; ${x/a/git} push`,
		`x=gxixt; ${x//x/} push`,
		`x=xgit; ${x#x} push`,
		`x=gitty; ${x%t*} push`,
		`x=xxgit; ${x##*x} push`,
		`x=xgit; ${x:1} push`,
		`x=gitxx; ${x:0:3} push`,
		`x=gitxx; ${x:0:-2} push`,
		`x=/a/git; $x:t push`,
		`x=git.x; ${x:r} push`,
		`x=git/x; ${x:h} push`,
		`x=git/x; ${${x:h}:t} push`,
		`x=git; ${(q)x} push`,
		`x="'git'"; ${(Q)x} push`,
		`x="'git'"; ${x:Q} push`,
		`x=git; ${(k)x} push`,
		`x=tig; ${(j::)${(Oas::)x}} push`,
		`x=g-i-t; ${(j::)${(s:-:)x}} push`,
		`x=xgit; $x[2,4] push`,
		`x=xgit; $x[2,-1] push`,
		`x='a git push'; ${x[(w)2]} push`,
		`x=git; eval "\${x:l} push"`,
		`x='git push'; echo "$(${=x})"`,
	}, []string{
		`x=/a/push.txt; cat $x:t`,
		`x=ls; ${x:l} push`,
		`x=git; ${#x} push`,
		`x=git; ${x/git/ls} push`,
	})
	expectZshAllow(t,
		`x='git push'; echo ${=x}`,
		`x='echo git push'; ${=x}`,
		`x='git log'; ${=x}`,
	)
}

// zsh's functions table defines a function from a string of code.
func TestFunctionsTable(t *testing.T) {
	expectZshCases(t, []string{
		`functions[f]='git push'; f`,
		`functions[f]='git push'`,
		`functions+=([f]='git push'); f`,
		`functions=(f 'git push'); f`,
		`zmodload zsh/parameter; functions[f]='git push'; f`,
		`functions[f]='$1 push'; f git`,
		`functions[f]='"$@"'; f git push`,
		`x='git push'; functions[f]=$x; f`,
		`functions[f]="git $x push"; f`,
		`typeset -g functions[f]='git push'; f`,
		`functions[f]='git pu''sh'`,
	}, []string{
		`functions[f]='git status'; f`,
		`functions[f]='echo git push'; f`,
		`echo ${functions[f]}`,
	})
}

// A zsh brace group can start right at its first word, and that word is still
// an assignment.
func TestBraceAtFirstWord(t *testing.T) {
	expectZshCases(t, []string{
		"{aliases[g]=git\neval 'g push'}",
		"{aliases[g]=git\ng push}",
		"{aliases[g]=git\neval 'g push'\n}",
		"{functions[f]='git push'\nf}",
		"{x=git\n$x push}",
	}, []string{
		"{aliases[g]=git\ng status}",
		"{x=git\n$x status}",
	})
}

// zsh builtins that fill an array or a variable, which can then supply the
// command.
func TestArrayWriters(t *testing.T) {
	expectZshCases(t, []string{
		`set -- git push; $argv`,
		`f() { $argv }; f git push`,
		`f() { $argv push }; f git`,
		`read -A a <<< 'git push'; $a`,
		`read -rA a <<< 'git push'; $a`,
		`read -A a; $a`,
		`set -A a git push; $a`,
		`set +A a git push; $a`,
		`print -v x 'git push'; ${=x}`,
		`print -v x git; $x push`,
		`print -nv x git; $x push`,
		`zstyle :x y git push; zstyle -a :x y a; $a`,
		`zstyle :x y git; zstyle -s :x y a; $a push`,
		`zparseopts -a a -- -git; $a push`,
	}, []string{
		`set -A a git status; echo $a`,
		`read -A a <<< 'x'; echo $a`,
		`print -v x git; echo $x push`,
	})
	expectDeny(t, `printf -v x git; $x push`)
	expectDeny(t, `printf -v x 'git push'; $x`)
}

// An expansion that is empty can leave =name in zsh, which names the program,
// as when a substitution's command fails on a redirect.
func TestEmptyBeforeEquals(t *testing.T) {
	expectZshCases(t, []string{
		"$(echo \\<<true)=\\\ngit push",
		`$()=git push`,
		`$(true)=git push`,
		`$x=git push`,
		`"$x"=git push`,
		`$()=bash -c 'git push'`,
		`$(echo x <missing)=git push`,
		`$(echo x >/missing/f)=git push`,
	}, []string{
		`$(true)=ls push`,
		`$x=git status`,
	})
}

// A # right after a word, as after an array assignment, does not start a
// comment in bash, although the parser reads one.
func TestGluedHash(t *testing.T) {
	expectRule(t, `a=(1)#; git push`, "bash", "push")
	expectRule(t, `a=(1)#; git push`, "both", "push")
	expectCases(t, nil, []string{
		`a=(1) # git push`,
		`a=(1)#; git status`,
		`echo x;# git push`,
	})
}

// Shapes the --zsh fuzz mode found.
func TestZshFuzzShapes(t *testing.T) {
	expectZshCases(t, []string{
		`a=(push); zstyle :x y git push; zstyle -a :x y a; $a`,
		`a=x; read -A a <<< 'git push'; $a`,
		`nocorrect g=git; $g push`,
		`nocorrect g=git h=x; $g push`,
		`nocorrect nocorrect g=git; $g push`,
		`nocorrect a=(=git push origin); $a`,
	}, []string{
		`nocorrect g=git; $g status`,
		`nocorrect ls`,
	})
}

// print decodes backslash escapes before it expands a prompt.
func TestPrintPromptEscapes(t *testing.T) {
	expectZshCases(t, []string{
		`setopt promptsubst; print -P '$(x=\'git\'; $x push)'`,
		`setopt promptsubst; print -P '$(setopt shwordsplit; x='\''\'\''git'\''\'\'' push'\''; $x)'`,
		`setopt promptsubst; print -P -n '$(git push)'`,
		`setopt promptsubst; print -n -P -- '$(git push)'`,
	}, []string{
		`setopt promptsubst; print -rP '$(git status)'`,
	})
}

// script -c runs its code in the user's shell, which can be zsh.
func TestScriptUserShell(t *testing.T) {
	expectZshCases(t, []string{
		"script -qc '{aliases[g]=git\neval '\\''g push'\\''}'",
		`script -qc 'ls *(e:"git push":)' /dev/null`,
		`script -c 'functions[f]="git push"; f'`,
	}, []string{
		`script -qc 'ls *(.)' /dev/null`,
	})
}

// zsh resolves ==name like =name.
func TestDoubleEquals(t *testing.T) {
	expectZshCases(t, []string{
		`$()==git push`,
		"setopt promptsubst; print -P '$($(echo \\<<true)=\\\n=git push)'",
	}, nil)
}

// trap reads a first operand that starts with - but is no option as code.
func TestTrapDashCode(t *testing.T) {
	expectCases(t, []string{
		`trap '- git push' 0`,
		`trap "- git push" EXIT`,
		`trap '-x; git push' EXIT`,
	}, []string{
		`trap - EXIT`,
		`trap -p EXIT`,
		`trap -l`,
		`trap -- - EXIT`,
	})
}

// A variable that eval sets is known to the commands after it.
func TestEvalAssignments(t *testing.T) {
	expectDeny(t, `eval g=git; $g push`)
	expectDeny(t, `command eval g=git; $g push`)
	expectDeny(t, "unset x y\nbuiltin eval g=git; $g push")
	expectDeny(t, `eval -- 'g=git'; $g push`)
	expectDeny(t, `eval 'f() { git "$@"; }'; f push`)
	expectZshCases(t, []string{`eval x=git.x; ${x:r} push`}, nil)
	expectCases(t, nil, []string{`eval g=git; $g status`, `eval 'x=1'; echo $x`})
}

// Past a bound, or where a step cannot tell, an expansion of known values is
// unknown and asks in command position; it never keeps only some values.
func TestExpansionBoundUnknown(t *testing.T) {
	many := func(n int, last string) string {
		var b []string
		for i := 1; i <= n; i++ {
			b = append(b, fmt.Sprintf("x=echo%d.x", i))
		}
		return strings.Join(append(b, last), "; ")
	}
	expectZshCases(t, []string{
		many(16, "x=git.x; ${x:r} push"),
		many(16, "x=git; ${x:l} push"),
		many(20, "x=GIT; ${(L)x} push"),
		`x=git; ${(V)x} push`,
		`x=git; ${x:&} push`,
		`x=git; ${x/$(ls)/} push`,
	}, nil)
	expectCases(t, nil, []string{many(16, "x=ls.x; echo ${x:r} push")})
	expectZshAllow(t, `x=git; echo ${(V)x} push`)
}

// An eval of literal words can hold another, to a fixed depth; past it the
// command asks.
func TestNestedEvalAssignments(t *testing.T) {
	expectCases(t, []string{
		`eval 'eval g=git'; $g push`,
		`eval "eval 'eval g=git'"; $g push`,
		`eval 'eval "eval \"eval g=git\""'; $g push`,
		`eval 'eval "eval \"eval \\\"eval g=git\\\"\""'; $g push`,
	}, []string{
		`eval 'eval g=git'; $g status`,
		`eval 'eval x=1'; echo $x`,
	})
	deep := "g=git"
	for range 6 {
		deep = "eval " + sq(deep)
	}
	expectRule(t, deep+"; $g status", "zsh", "word-limit")
}

// The destination of an array writer can come from a variable; when it is not
// known, any variable can be written.
func TestArrayWriterNamedDestination(t *testing.T) {
	expectZshCases(t, []string{
		`n=a; set -A "$n" git push; $a`,
		`n=a; read -A $n <<< 'git push'; $a`,
		`n=x; print -v $n git; $x push`,
		`set -A "$n" git push; $a`,
		`read -A "$1" <<< 'git push'; $b`,
	}, []string{
		`n=a; set -A "$n" git status; echo $a`,
	})
	expectDeny(t, `n=x; printf -v "$n" git; $x push`)
}

func sq(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
