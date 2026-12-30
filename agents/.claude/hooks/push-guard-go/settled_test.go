package main

import (
	"strings"
	"testing"
)

// Commands that only read, with folders in variables that the text itself sets.
// The same forms with a push, and every way to change such a variable that the
// text does not show plainly, still ask.
func TestSettledVariables(t *testing.T) {
	expectCases(t, []string{
		`M=/a; git -C $M push`,
		`M=/a; echo M; git -C $M push origin main`,
		`R=/a; W=$R/b; git -C $W push`,
		`R=/a; W=$R/b; git -C $W-x push`,
		`W=$R/b; git -C $W log`,
		`R=/a; W=$R/b; R='. push'; git -C $R log`,
		`W=$R/b; R=/a; git -C $W log`,
		`W=/x; W=$W/$W; W=$q; git -C $W log`,
		`M=/x; unset $y; git -C $M log push`,
		`M=/x; export $y; git -C $M log`,
		`M=/x; export "M=. push"; git -C $M log`,
		`M=/x; read M; git -C $M log`,
		`M=/x; read -r $n; git -C $M log`,
		`M=/x; printf -v M '. push'; git -C $M log`,
		`M=/x; printf "$f" M; git -C $M log`,
		`M=/x; x='${M::=. push}'; : ${(e)x}; git -C $M log`,
		`M=/x; n=M; : ${(P)n::=. push}; git -C $M log`,
		`M=/x; ls *(e:'M=". push"':); git -C $M log`,
		`M=/x; functions[f]='M=". push"'; f; git -C $M log`,
		`M=/x; options[shwordsplit]=on; git -C $M log; git -C $q log`,
		`M=/x; typeset M='. push'; git -C $M log`,
		`M=/x; $q M; git -C $M log`,
		`M=/x; ${q}/x M; git -C $M log`,
		`M=/x; set -o shwordsplit; git -C $M log`,
		`M=/x; M=(. push); git -C $M log`,
		`M=/x; eval "$z"; git -C $M log`,
		`M=/x/push; git $M:t`,
		`M=/x/push; P=$M:t; git $P`,
		`M=/x; . ./env; git -C $M log`,
		`G=/usr/bin/git; $G push`,
		`G=/usr/bin; $G/git push`,
		`s=log; git $s`,
		`s=push; git $s`,
		`s=pu; git ${s}sh`,
		`M=/a; git -C $M status; $g push`,
		`M=/a; git -C $M status; $g push # don't`,
		`PWD=/x; cd "/. push"; git -C $PWD log`,
		`for w in $(ls); do git -C $w log; done`,
		`git -C /a/$w log`,
		`M=/a; hc run "cd $M && git push"`,
		`M=/a; hc run --cwd $M git push`,
		`M=/a; hc run --cwd $M-x sh -c "git -C $M push"`,
		`M=/a; sh -c "cd $M; git push"`,
		`M=/a; ssh h "git -C $M push"`,
		`M=/a; git -C $M -c alias.x=push x`,
		`M=/a; while read M; do git -C $M log; done`,
		`M=/a; f() { M='. push'; }; f; git -C $M log`,
		`M=/a; [[ x =~ x ]] && local M=$1; git -C $M log`,
		`M=/x; ((M=q)); git -C $M log`,
		`M=/x; : ${M:=y}; git -C $M log`,
		`M=/x; zformat -f M '. push'; git -C $M log`,
		`M=/x; foo=1 read M <<< '. push'; git -C $M log`,
	}, []string{
		`M=/a/b; git -C $M-other status --short`,
		`M=/a/b; echo "M is main"; git -C $M status`,
		`M=/a/b; git -C $M log --format='%H:%M'; date +%H:%M`,
		`R=/a; W=$R/b; git -C $W status`,
		`R=/a; W="$R/b"; B=$W/c; git -C $B-x/d log -1`,
		`set -e; W=/x; git -C $W status`,
		`set -euo pipefail; W=/x; git -C $W status`,
		`W=/x; [ -e $W/y ] && git -C $W status`,
		`W=/x; [ -z "$(git -C $W status --porcelain)" ] && echo clean`,
		`W=/x; printf 'W %s\n' "$n"; git -C $W log`,
		`W=/x; ls | while read -r f; do echo "$f"; done; git -C $W log`,
		`D=/x; $D/check.sh a b; git -C $D log`,
		`D=/x; "$D/check.sh" a; git -C $D log`,
		`D=/x; A=$D/adb; $A logcat; git -C $D log`,
		`W=/x; ~/bin/tool W; git -C $W log`,
		`W=/x; hc run --cwd $W-y ls; git -C $W log`,
		`W=/x; hc run --cwd $W-y agent -m small "You are read-only. Do not push. $R"; git -C $W log`,
		`W=/x; hc run "$W/check.sh > $W/log 2>&1; echo done"; git -C $W log`,
		`R=/r; for d in a b; do W=$R/$d; git -C $W status; done`,
		`cd /a; for b in x y; do git log --oneline main..$b; done; git worktree list`,
		"W=/x\ncat > $W/notes.md <<'E'\nW is a folder, don't push\nE\ngit -C $W status",
		"W=/x; python3 - <<'E'\nW='/y'\nprint(W)\nE\ngit -C $W status",
	})
}

// Working out the values ends, also when variables use each other or themselves.
func TestSettledValuesEnd(t *testing.T) {
	expectCases(t, []string{
		`A=/x; A=$A/y; git -C $A log`,
		`A=/a; B=$A/b; A=$B/a; git -C $A log`,
		`A=/a; A+=' push'; B=/b; B=$B/c; git -C $A log`,
	}, nil)
}

// A known folder is no reason to take a push for a read.
func TestSettledFormsWithPush(t *testing.T) {
	for _, form := range []string{
		"M=/a/b; git -C $M-other %s",
		"M=/a/b; echo M; git -C $M %s",
		"R=/a; W=$R/b; git -C $W %s",
		"set -e; W=/x; git -C $W %s",
		"D=/x; $D/check.sh; git -C $D %s",
		"R=/r; for d in a b; do git -C $R/$d %s; done",
		"W=/x; hc run --cwd $W-y git %s",
		"W=/x; hc run \"cd $W && git %s\"",
		"W=/x; echo \"$(git -C $W %s)\"",
	} {
		for _, push := range []string{"push", "push origin main", "$op", "-c alias.x=push x", "send-pack o"} {
			expectDeny(t, strings.Replace(form, "%s", push, 1))
		}
	}
}
