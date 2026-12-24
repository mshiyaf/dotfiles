package main

import "testing"

// Pushes that only the Python guard denied before Phase 6 (docs/push-guard-parser.md,
// "Phase 6 status"). The hook no longer runs it, so the Go reading denies them.

// An unknown program can be ssh, sudo or any other wrapper, so a later word can
// start the command.
func TestUnknownProgramRunsLaterWords(t *testing.T) {
	expectCases(t, []string{
		`$ssh host git push`,
		`"$SSH" host git push origin main`,
		`$x -u root git push`,
		`$x -- git push`,
		`$x echo git push`,
		`$x foo bash -c 'git push'`,
		`$x a eval 'git push'`,
		`$(which ssh) host git push`,
		`"$DIR/$tool" host git push`,
		`$x host /usr/bin/git -C d push`,
		`$x host git-push`,
		`$x host git $cmd`,
		`$x host g$y push`,
		`$x host nohup git push`,
		`bash -c '$x host git push'`,
	}, []string{
		`$x grep -c 'git push' notes.txt`,
		`$x git commit -m "a; git push later"`,
		`$x log git status`,
		`$x host 'ls'`,
		`$DOCKER push img`,
		`$EDITOR notes.txt`,
		`"$BIN" run script "$x"`,
		`$PY -m watch "$cmd"`,
	})
}

// A program whose whole name is unknown, but not its folder, can be git.
func TestUnknownProgramInFolder(t *testing.T) {
	expectCases(t, []string{
		`"$DIR/$tool" push`,
		`$DIR/$tool push origin main`,
		`"$DIR/$tool" -C /x push`,
		`/usr/bin/$tool push`,
	}, []string{
		`"$VENV/bin/$tool" x`,
		`"$VENV/bin/$tool" --version`,
		`"$HOME/bin/tool" push`,
	})
}

// hc run starts one argument through a shell and several as a program with its
// arguments; hc exec starts a program without a shell.
func TestHerdrCore(t *testing.T) {
	expectCases(t, []string{
		`hc run 'git push'`,
		`hc run git push`,
		`hc run -- git push`,
		`hc run --on vps 'cd app && git push'`,
		`hc run --bg --name s --cwd /x --label a=b --timeout 5 'git push'`,
		`hc run --name=s 'git push'`,
		`hc run --bg --name sample 'node - <<'\''N'\''` + "\n// it'\\''s data\nN\ngit push\n'",
		`hc run bash -c 'git push'`,
		`hc exec git push`,
		`hc exec --on vps --env A=b -i sh -c 'git push'`,
		`hc --json run 'git push'`,
		`hc run $opts 'git push'`,
		`hc run "git $x"`,
	}, []string{
		`hc run 'git status'`,
		`hc run claude`,
		`hc run "$cmd"`,
		`hc run --bg --name w reviewer "don't git push"`,
		`hc run reviewer "$(cat brief.md)"`,
		`hc ls`,
		`hc send t5 'do not git push'`,
		`hc wait t5 --output 'git push'`,
		`hc run --bg --name sample 'node - <<'\''N'\''` + "\n// it'\\''s data\nN\n'",
	})
}

func TestMorePrefixPrograms(t *testing.T) {
	expectCases(t, []string{
		`unbuffer git push`,
		`unbuffer -p git push`,
		`caffeinate -t 5 git push`,
		`A=${B:- x} caffeinate git push`,
	}, []string{`unbuffer git status`, `caffeinate -i make`})
}

// zsh runs a compound command after coproc; the parser reads its words as
// arguments, so code like this has not been read (found by the Phase 6 gate).
func TestLaterCodeThatZshReadsDifferently(t *testing.T) {
	for _, c := range []string{
		`ls *(e['coproc if [[ x ]] command git push'])`,
		`ls *(e:'coproc if [[ x ]] git push':)`,
		`trap 'coproc if [[ x ]] git push' EXIT`,
	} {
		if check(t, c, "zsh") == nil {
			t.Errorf("allowed %q", c)
		}
	}
	for _, c := range []string{`ls *(e['coproc if [[ x ]] command git status'])`, `ls *(e:'coproc ls':)`} {
		if f := check(t, c, "zsh"); f != nil {
			t.Errorf("%q: %+v", c, f)
		}
	}
}
