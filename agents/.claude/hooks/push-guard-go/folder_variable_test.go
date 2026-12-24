package main

import (
	"encoding/json"
	"testing"
)

// zsh does not split an unquoted $VAR, so in an agent that runs zsh the value
// of git -C is one folder, or nothing.
func TestFolderFromVariable(t *testing.T) {
	for _, c := range []string{
		`git -C $VAR log`,
		`git -C ${VAR} diff --stat`,
		`git -C $VAR/sub status`,
		`git -C $HOME/dev/x log --oneline -5 | head`,
		`VAR=/x; git -C $VAR log`,
		`cd /x && git --git-dir $VAR status`,
		`for d in a b; do git -C $d status; done`,
	} {
		expectRule(t, c, "zsh", "")
		for _, d := range []string{"bash", "both"} {
			expectRule(t, c, d, "git-option-fields")
		}
	}
	for _, c := range []string{
		`git -C $VAR push`,
		`git -C $VAR $cmd`,
		`git -C $VAR log push`, // $VAR can be empty: git -C log push
		`git -C $VAR stash push`,
		`VAR='. push'; git -C $VAR log; setopt shwordsplit`,
		`setopt shwordsplit; git -C $VAR log`,
		`builtin setopt shwordsplit; git -C $VAR log`,
		`s=setopt; $s shwordsplit; git -C $VAR log`,
		`emulate sh; git -C $VAR log`,
		`eval "$x"; git -C $VAR log`,
		`source ./env; git -C $VAR log`,
		`options[shwordsplit]=on; git -C $VAR log`,
		`VAR=(. push); git -C $VAR log`,
		`read -A VAR; git -C $VAR log`,
		`: ${(A)VAR::=. push}; git -C $VAR log`,
		`n=VAR; set -A "$n" . push; git -C $VAR log`,
		`typeset -a VAR; git -C $VAR log`,
		`git -C $path log`,
		`git -C $@ log`,
		`git -C $1 log`,
		`git -C $=VAR log`,
		`git -C ${=VAR} log`,
		`git -C $~VAR log`,
		`git -C $VAR* log`,
		`git -C $(pwd) log`,
		`git -C {$VAR,push} log`,
		`git -c $VAR log`,
		`bash -c 'git -C $VAR log'`,
	} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	// Command Code may run another shell.
	raw, err := json.Marshal(map[string]any{"tool_name": "shell", "tool_input": map[string]any{"command": `git -C $VAR log`}})
	if err != nil {
		t.Fatal(err)
	}
	r, _ := readingsFor("zsh")
	if _, f := decideClient(raw, r, commandCode); f == nil {
		t.Error("--client commandcode: want deny, got allow")
	}
}

// A brace expansion of a few thousand words is read whole.
func TestLongBraceExpansions(t *testing.T) {
	digits := "{0,1,2,3,4,5,6,7,8,9}"
	expectCases(t, []string{
		`git push {1..300}`,
		`sudo rm /var/log/*.` + digits + digits + digits + digits + digits,
		`xargs ls {1..300}; git push`,
	}, []string{
		`sudo rm -f /var/log/*/*.` + digits + digits + digits,
		`git add src/*/{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,c,d}.*`,
		`timeout 5 ls {1..300}`,
	})
}
