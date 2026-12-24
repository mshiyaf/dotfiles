package main

import "testing"

// Each place where push-guard.py finds a push, by the name of its function there.
// The Go reading decides alone, so it has to deny every one of these.
func TestPythonDetectors(t *testing.T) {
	for name, cases := range map[string][]string{
		"git_is_push/options": {
			`git -C /r push`, `git -c a=b push`, `git --git-dir /r push`, `git --work-tree=/r push`,
			`git --namespace x push`, `git --super-prefix x push`, `git --no-pager -P push`,
		},
		"git_is_push/exec-path":        {`git --exec-path push`, `git --exec-path /x push`, `git --exec-path=/x push`},
		"git_is_push/splitting option": {`git --no-pager$x log`, `git -C .${x}origin log`, `git -c $k log`},
		"git_is_push/vanishing value":  {`git -C "$x" push`, `git -C "$x" -C "$y" push`, `git -C "$x" "$y" log`},
		"git_is_push/subcommand": {
			`git $x`, `git "$x"`, `git pus?`, `git [p]ush`, `git p${x}h`, `git $(w)`, "git `w`", `git {push,}`,
		},
		"alias_is_push": {
			`git -c alias.p=push p`, `git -c alias.p=q -c alias.q=push p`, `git -c 'alias.p=!git push' p`,
			`git -c "alias.p=$y" p`, `git -c "alias.p=!git $y" p`,
		},
		"alias_is_push/config-env": {`git --config-env=alias.p=V p`, `git --config-env alias.p=V p`},
		"unwrap/sudo":              {`sudo -u r git push`, `sudo --user r git push`, `doas -u r git push`, `sudo $o git push`},
		"unwrap/env": {
			`env -i A=1 git push`, `env -u X git push`, `env -C /r git push`, `env -S 'git push'`, `env -iS 'git push'`,
			`env -S 'git -C /r' push`, `env --split-string='git -C /r' push`, `env -S 'git -C' .${x}o`,
		},
		"unwrap/prefix": {
			`command -p git push`, `exec -a n git push`, `nohup git push`, `builtin git push`, `setsid -w git push`,
			`time git push`, `/usr/bin/time -f x git push`, `nice -n 5 git push`, `timeout -s KILL 5 git push`,
		},
		"unwrap/xargs":              {`xargs git push`, `xargs -n 1 -I {} git push {}`},
		"scan_words/assignment":     {`A=1 git push`, `A=$B git push`, `A[1]=2 git push`},
		"scan_words/keyword":        {`if git push; then :; fi`, `! git push`, `{ git push; }`, `while git push; do :; done`},
		"scan_words/brace":          {`{git,push}`, `{git,push} origin`},
		"scan_words/could be git":   {`"$D/$t" push`, `$D/git push`, `gi? push`, `g$t push`, `git$t push`, `"$D/$t" "$op"`},
		"scan_words/git-push":       {`git-push`, `/usr/lib/git-core/git-push`, `git-pus?`, `git-$t`},
		"scan_words/could be bash":  {`$x -c 'git push'`, `ba$t -lc 'git push'`, `$x <<< 'git push'`, `$D/bash -c 'git $op'`},
		"scan_words/could be su":    {`$x u -c 'git push'`, `s$t u -c 'git $op'`},
		"scan_words/could be eval":  {`$x 'cd r;' 'git push'`, `e$t 'git $op'`, `$x 'git pus?'`},
		"scan_words/later words":    {`$x -u r git push`, `$x sudo git $op`, `$x h git-push`, `$x [p]ush`},
		"scan_words/shell":          {`bash -c 'git push'`, `zsh -fc 'git push'`, `sh -o errexit -c 'git push'`, `bash <<< 'git push'`},
		"scan_words/eval":           {`eval git push`, `eval 'git' "push"`},
		"scan_words/su":             {`su -c 'git push'`, `su u --command 'git push'`},
		"scan_words/find":           {`find . -exec git push \;`, `find . -okdir git push \;`},
		"scan_string/heredoc":       {"bash <<E\ngit push\nE", "cat <<E | sh\ngit push\nE", "sudo bash -s <<'E'\ngit push\nE"},
		"scan_string/substitution":  {`echo $(git push)`, "echo `git push`", `echo "$(git push)"`, `cat <(git push)`, `x=$(git push)`},
		"scan_string/quoting":       {`g\it 'pu'sh`, `$'\x67it' "push"`, "git pu\\\nsh"},
		"is_push/unreadable quotes": {`$g push # don't`, `$g -C '' pus?`, `bash -c "$c" # don't`},
	} {
		t.Run(name, func(t *testing.T) { expectCases(t, cases, nil) })
	}
}
