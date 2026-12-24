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
		`$ssh host 'cd r && git push'`,
		`"$SSH" -p 22 host "cd $d; git push origin main"`,
		"$x host '\ngit push'",
		`$x host 'echo $(git push)'`,
		`a=(git push); $x -u root $a`,
		`a=(git push); env -- A=b $x -c k=$v "${a[@]}"`,
		"a=(git push); source /dev/stdin <<< '$G -C . ${a[@]}'",
		// ssh joins its words, and the remote shell splits them again.
		`$x command git -c 'alias.p=!git push' status`,
		`$x host git -c 'alias.p=!git push' status`,
		`$x host env command' git push # it'`,
		`$x env git -C '' stash push origin`,
		// With x=ssh the remote shell runs the second command.
		`$x git commit -m "a; git push later"`,
	}, []string{
		`$x log git status`,
		`args=(a b); $PY run "${args[@]}"`,
		`$PY -m tool run "$@"`,
		`$ssh host 'cd r && make'`,
		`$x commit -m 'git push fix'`,
		`$x grep 'git push' notes.txt`,
		`$x git log --grep 'git push'`,
		`$x git stash push -m "wip now"`,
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
		// The subcommand can be push, or appear once an option is split.
		`"$DIR/$tool" "$op"`,
		`"$DIR/$tool" $op`,
		`"$DIR/$tool" pus?`,
		`"$DIR/$tool" {push,origin}`,
		`"$DIR/$tool" -C /r "$op"`,
		`"$DIR/$tool" -C $r log`,
		`"$DIR/$tool" --no-pager$x log`,
		`"$DIR/$tool" $(echo push)`,
		`$DIR/$tool "$op"`,
		`/usr/bin/$tool "$op"`,
		`sudo "$DIR/$tool" "$op"`,
		`$x "$DIR/$tool" "$op"`,
		`$x -u root "$DIR/$tool" pus?`,
		`bash -c '"$DIR/$tool" "$op"'`,
		`$DIR/* push`,
		`$DIR/g* "$op"`,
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

// In "git -C $x log" the outer shell puts the text of $x into the code, and the
// inner one splits it, whatever shell it is: x='. push' pushes.
func TestVariableInShellArgumentBeforeSubcommand(t *testing.T) {
	expectCases(t, []string{
		`bash -c "git -C $x log"`,
		`zsh -c "git -C $x log"`,
		`sh -c "cd /r && git --git-dir=$x status"`,
		`bash -c "git -c k=$v status"`,
		`env A=b bash -lc "git -C /r/$x log"`,
		"sh <<E\ngit -C $x log\nE",
		`sh <<< "git -C $x log"`,
		`su -c "git -C $x log"`,
		`xargs -I{} sh -c "git -C $x log {}"`,
	}, []string{
		`bash -c "git -C '$x' log"`,
		`bash -c "git -C \"$x\" log"`,
		`bash -c "git log $x"`,
		`bash -c "cd $x && git status"`,
		`bash -c "git -C /r log $x"`,
		"cat <<E\ngit -C $x log\nE",
		"sh <<E\ngit -C /r log $x\nE",
		`xargs -I{} sh -c "git -C '{}' log"`,
		`xargs -I{} sh -c "git log {}"`,
	})
}

// An unknown program can be a shell, which runs the text it is given as input,
// or eval, which runs its joined arguments.
func TestUnknownProgramAsShell(t *testing.T) {
	expectCases(t, []string{
		`"$runner" <<< 'git push'`,
		`$runner <<< 'git push'`,
		`$runner -s <<< "cd r && git push"`,
		`"$DIR/$sh" <<< 'git push'`,
		`"$DIR/$sh" -c 'git push'`,
		`$DIR/* <<< 'git push'`,
		`sudo $runner <<< 'git push'`,
		`$x -u root $runner <<< 'git push'`,
		`"$runner" <<< "git $op"`,
		`"$runner" <<< "git -C $d push"`,
		`"$runner" <<< $'git push\n'`,
		"$runner <<E\ngit push\nE",
		"$runner <<'E'\ncd r\ngit push\nE",
		"$runner -s -- a <<-E\n\tgit push\n\tE",
		`bash -c '"$runner" <<< "git push"'`,
		`$x 'cd r;' 'git push'`,
		`$x 'cd r; git' push`,
		`$x -c 'git push'`,
		`$x user -c 'git push'`,
		`$x grep -c 'git push' notes.txt`, // su grep -c runs it
		`$x 'git' 'push'`,
	}, []string{
		`"$runner" <<< 'git status'`,
		`"$runner" <<< "$text"`,
		`$PAGER <<< 'do not git push'`,
		`cat <<< 'git push'`,
		"$runner <<E\nnote: git push\nE",
		"$runner <<E\ngit $x\nls $y\nE",
	})
}

// With x=eval, x=su, x=ssh or t=bash, and op=push, each of these pushes.
func TestUnknownProgramRunsUnknownGitCommand(t *testing.T) {
	expectCases(t, []string{
		`$x 'git $op'`,
		`$x "git $op"`,
		`$x 'git pus?'`,
		`$x 'git -C $d log'`,
		`$x 'cd r; git $op'`,
		`$x h 'cd r; git pus?'`,
		`$x u -c 'git $op'`,
		`$x git -c 'git $op'`,
		`$x -u r u -c 'git pus?'`,
		`timeout 5 $x 'git $op'`,
		`$x bash -c 'git $op'`,
		`$x -u r eval 'git pus?'`,
		`e$t 'git $op'`,
		`e$t 'git push'`,
		`e$t 'g* push'`,
		`s$t u -c 'git push'`,
		`s$t u -c 'git $op'`,
		`"$D/$t" 'git $op'`,
		`"$D/$t" h 'git push'`,
		`"$D/$t" h 'git $op'`,
		`"$D/$t" grep 'git push' f`,
		`"$D/$t" -c "$c"`,
		`"$D/$t" -lc $c`,
		`"$D/$t" log $r`,
		`"$D/$t" -C "$d" log`,
		`$x/bash 'g* push'`,
		`$x=1 'git $op'`,
		`bash -c "$x=1 'g* pus?'"`,
		`$x bash 'g* push'`,
		`$x -u r 'g* push'`,
		// t can be 'git push', which an unquoted $t splits.
		`$D/$t`,
		`$D/$t x`,
		`/usr/bin/$t log`,
		`bash -c "$D/$t"`,
		`bash -c "$D/$t log"`,
		`bash -c "cd r && gi? log $r"`,
		"\"$D/$t\" <<E\ngit $op\nE",
		"/usr/bin/$t <<'E'\ncd r\ngit pus?\nE",
		`$x [p]ush`,
		`"$x" [p]ush`,
		`$x ?ush`,
		`env -- "$x" -C r ?ush`,
		`$x *sh`,
		`$x -u r [p]ush`,
	}, []string{
		`$x 'git status'`,
		`$x 'git log $r'`,
		`$x -m 'print(1)'`,
		`e$t x`,
		`s$t u`,
		`"$D/$t" log -n 5`,
		`$D/python 'print(1)'`,
		"\"$D/$t\" <<E\nhello $name\nE",
		`$x [a-z]*.txt`,
	})
}
