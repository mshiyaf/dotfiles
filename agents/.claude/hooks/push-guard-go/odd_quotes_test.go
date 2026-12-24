package main

import "testing"

// push-guard.py could not read these commands and denied them all. With g=git, or
// d='. push', they push, so the Go reading denies them too.
func TestInheritedProgramWithOddQuotes(t *testing.T) {
	expectCases(t, []string{
		`$g push # don't`,
		`"$g" push # don't`,
		`${g} push origin # it's`,
		`$g pus? # don't`,
		`$g $op # don't`,
		`$g -C '' pus?`,
		`$g -C '' push`,
		`"$g" '' push`,
		`$g bash '' push`, // g='git push'
		`$g push -o "it's"`,
		`$g push <<< "it's"`,
		"# it's fine\n$g push",
		"cat <<E\nit's\nE\n$g push # it's",
		`echo $'a\'b'; $g push`,
		`echo "$(echo $'it\'s')"; timeout 5 $g push`,
		`taskset 1 $g $'push' origin # don't`,
		`echo $(echo $'it\'s'); "$x" command git -c 'alias.p=!git push' status`,
		`bash -c "$c" # don't`,
		`bash -c '$g push # don'\''t'`,
		`xargs $g push # don't`,
		`$g/x # don't`, // g='git push o'
		`find . -exec $g push \; # don't`,
		`trap "git --git-dir="$d" log" 0 # it's`,
		`trap "git --git-dir=$d log" 0 # it's`,
		"trap \"cat <<'E'\nit's\nE\ngit --git-dir=\"$d\" log\" 0",
		`echo $(echo $'it\'s'); watch /usr/bin/git --git-dir="$d" log`,
		"ssh host '$(cat <<E\n$($x ${g:-git} *)\nE)' # it's",
		// It denied these for other words that are no push.
		`a=(git push); $g push`,
		`$x gi? log`,
		`$x origin push!`,
		// The parser does not read an array assignment before a command.
		`bash -c "A[1]=2 git -C $d log"`,
		`bash -c "A[1]=2 git -c alias.p=$y p"`,
		"echo # don't\n$g push\necho # it's",
		`echo $'a\'b'; $g push # don't`,
		`$x log; echo {push,x}`,
		"trap \"cat <<'E'\nit's\nE\n\\$g push\" 0",
		"ssh h 'cat <<E\nit'\\''s\nE\n$g push'",
		`$x env gi}t log`,
		`$x \command g{it log`,
		`d=/r; git -C $d log; $x`,
		`env A=$x git status # it's`,
		`sudo A=$x git status # it's`,
		// push-guard.py also misread "" before an expansion.
		`bash -c ""$x" $op"`,
		`sudo bash -c ""$x" log $r"`,
		`bash -c ''$x' push'`,
		// The shell of a trap or watch splits d again.
		`trap "git --git-dir=$d log" 0`,
		`watch git --git-dir="$d" log # it's`,
		`watch "git -C $d status" # it's`,
		// r can hold '; git push', in text that a shell reads.
		`watch log $r # it's`,
		`ssh h log $r # it's`,
		`ssh h "cd $r && ls" # it's`,
		`trap "rm -rf $r" 0 # it's`,
		`eval log $r # it's`,
		`bash -c "ls $r" # it's`,
		`flock l -c "ls $r" # it's`,
	}, []string{
		`ssh h 'cd $r && ls' # it's`,
		`trap 'git -C "$d" log' 0`,
		`watch git --git-dir="$d" log`,
		`trap "rm -rf $d" 0`,
		// Nothing here can become a push.
		`echo a # don't`,
		"# it's fine\nls",
		`python3 -c "print(1)" # what's`,
		`echo $'a\'b'`,
		`echo "$x" # don't`,
		`git log $ref # don't`,
		`cd "$d" && make # it's`,
		"python3 - <<'PY'\n# it's\nPY",
		// These quotes are plain, so main's decision was the Go reading's.
		`$EDITOR notes.txt`,
		`echo ""$x`,
		`a=(git push); echo "${a[@]}"`,
		`$x ls *.go`,
		"$x -; cat <<E\ngit $y\nit's\nE",
		`$x "{a}"`,
		`d=/r; git -C $d log`,
		`env A=$x git status`,
		`$D/foo "" log`,
		`$D/foo "it's"`,
		`~/bin/foo ""`,
		`hc run "echo 'a$x"`,
		`hc run "$x; echo it's"`,
		`bash -c "$x"" log"`,
		`$EDITOR 'a b' # "ok"`,
		"$PY - <<'E'\nprint(\"it's\")\nE",
	})
}

func TestQuotesUnreadable(t *testing.T) {
	for text, want := range map[string]bool{
		`a 'b' "c"`:                        false,
		`a # don't`:                        true,
		`a "it's"`:                         false,
		`a "x\"y"`:                         false,
		`a \'`:                             false,
		`a \`:                              true,
		`echo $'a\'b'`:                     true,
		`echo $'a\nb'`:                     false,
		`echo $(echo a # don't` + "\n)":    true,
		"echo `echo it's`":                 true,
		`echo "$(echo 'a)b')"`:             false,
		"cat <<E\nit's\nE":                 false,
		"cat <<'E F'\nit's\nE F\nls":       false,
		"cat <<-E\n\tit's\n\tE\nls":        false,
		"cat <<E\nx\nE\nit's":              true,
		"x=\"$(cat <<'E'\nit's\nE\n)\"":    false,
		"x=\"$(cat <<'E'\nit's \" x\nE\n)": true,
		"cat <<< it's":                     true,
	} {
		if got := quotesUnreadable(text, 0); got != want {
			t.Errorf("%q: got %v, want %v", text, got, want)
		}
	}
}
