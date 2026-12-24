package main

import "testing"

// git -C $VAR is one folder only when the text itself gives VAR such a value. An
// inherited VAR can be '. push' in a shell that splits it, or an array.
func TestFolderFromVariable(t *testing.T) {
	expectCases(t, []string{
		// VAR is inherited.
		`git -C $VAR log`,
		`git -C ${VAR} diff --stat`,
		`git -C $VAR/sub status`,
		`git -C $HOME/dev/x log --oneline -5 | head`,
		`cd /x && git --git-dir $VAR status`,
		`D=/x; git -C $D/$VAR log`,
		// Its value is not plain.
		`VAR='. push'; git -C $VAR log`,
		`VAR='*'; git -C $VAR log`,
		`VAR=; git -C $VAR log push`,
		`VAR=~/x; git -C $VAR log`,
		`VAR=$HOME/x; git -C $VAR log`,
		`VAR=$(pwd); git -C $VAR log`,
		`VAR=/x; VAR+=' push'; git -C $VAR log`,
		`VAR=/x; [ -d y ] && VAR='. push'; git -C $VAR log`,
		`VAR=(. push); git -C $VAR log`,
		`for d in a '. push'; do git -C $d status; done`,
		`for d in *; do git -C $d status; done`,
		`for d in; do :; done; git -C $d status`,
		`for d; do git -C $d status; done`,
		// The assignment may not have run, or not in this shell.
		`git -C $VAR log; VAR=/x`,
		`VAR=/x git -C $VAR log`,
		`false && VAR=/x; git -C $VAR log`,
		`true || VAR=/x; git -C $VAR log`,
		`(VAR=/x); git -C $VAR log`,
		`VAR=/x | cat; git -C $VAR log`,
		`VAR=/x & git -C $VAR log`,
		`f() { VAR=/x; }; git -C $VAR log`,
		`if ls; then VAR=/x; fi; git -C $VAR log`,
		`while git -C $VAR log; do VAR=/x; done`,
		`for d in a b; do ls; done; git -C $e log`,
		// Something else can change it, or how it splits.
		`VAR=/x; unset VAR; git -C $VAR log push`,
		`VAR=/x; read VAR; git -C $VAR log`,
		`VAR=/x; n=VAR; printf -v "$n" '. push'; git -C $VAR log`,
		`VAR=/x; eval "$y"; git -C $VAR log`,
		`VAR=/x; source ./env; git -C $VAR log`,
		`VAR=/x; typeset -a VAR; git -C $VAR log`,
		`VAR=xpushx; IFS=x; git -C $VAR log`,
		`git -C $path log`,
		`git -C $@ log`,
		`git -C $1 log`,
		`VAR=/x; git -C {$VAR,push} log`,
		`VAR=/x; git -C $VAR* log`,
		`VAR=/x; git -C $VAR push`,
		`VAR=/x; git -C $VAR $cmd`,
		`VAR=/x; git -C $VAR stash push; git push`,
		`bash -c 'git -C $VAR log'`,
	}, []string{
		`VAR=/x; git -C $VAR log`,
		`VAR=/x; git -C ${VAR} log --oneline`,
		`VAR="/x/y-z" && git -C $VAR/sub status`,
		`cd /x && VAR=/y && git -C $VAR status`,
		"VAR=/x\nls\ngit -C $VAR log | head",
		`export VAR=/x; git --git-dir $VAR status`,
		`VAR=/x; (cd y; git -C $VAR log)`,
		`VAR=/x; if ls; then git -C $VAR log; fi`,
		`VAR=/x; echo "$(git -C $VAR log)"`,
		`A=/x; B=y; git -C $A/$B log`,
		`for d in a b; do git -C $d status; done`,
		`R=/r; for d in a b; do echo $d; git -C $R/$d status; done`,
		`git -C "$VAR" log`,
	})
}
