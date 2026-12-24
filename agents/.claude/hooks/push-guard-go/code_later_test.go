package main

import (
	"fmt"
	"strings"
	"testing"
)

// Code that runs later or elsewhere (docs/push-guard-parser.md, "Phase 3b
// status"). The oracle confirmed a push for the deny cases it can run; it does
// not run pagers, editors, git svn or git flow, and has no real remote host.

// trap runs its first operand when the signal arrives or the shell ends.
func TestTrapCode(t *testing.T) {
	expectCases(t, []string{
		`trap 'git push' EXIT`,
		`trap 'git push' 0`,
		`trap -- 'git push' EXIT`,
		`trap "git push" DEBUG; true`,
		`trap 'git push' ERR; false`,
		`f() { trap 'git push' RETURN; }; f`,
		`builtin trap 'git push' EXIT`,
		`trap 'echo; git push' INT TERM`,
		`bash -c "trap 'git push' EXIT"`,
		`trap 'git p"ush"' 0`,
		`x='git push'; trap "$x" EXIT`,
		`x='git push'; trap $y "$x" EXIT`,
		`trap "$(echo git push)" 0`,
		`trap "$(printf '%s' 'git push' | cat)" 0`,
		`g=git; trap '$g push' 0`,
		`f() { git "$@"; }; f status; trap 'f push' EXIT`,
		`trap "trap 'git push' EXIT" EXIT`,
	}, []string{
		`trap 'rm -rf "$tmp"' EXIT; git status`,
		`tmp=$(mktemp -d); trap "rm -rf $tmp" EXIT`,
		`trap - EXIT; echo git push`,
		`trap -p EXIT; echo git push`,
		`trap '' INT; echo git push`,
		`trap 'echo git push' EXIT`,
	})
}

// Prompts, startup file names and exported functions are expanded or run by a
// shell. No -x or -i is needed: the shell that uses them can start anywhere.
func TestPromptAndStartupVariables(t *testing.T) {
	expectCases(t, []string{
		`PS4='$(git push)' bash -xc :`,
		`export PS4='$(git push)'; bash -xc :`,
		`PS4='$(git push)'; set -x; true`,
		`PS4='$(git [p]ush \)' bash -xc :`,
		`PS4='$(g=git; $g push)' bash -xc :`,
		"PS4='$(shopt -s expand_aliases\nalias g=git\ng push)' bash -xc :",
		"PS4='`git push`' bash -xc :",
		`PS4='${x:-$(git push)}' bash -xc :`,
		`PS4='\044(git push)' bash -xc :`,
		`env PS4='$(git push)' bash -xc :`,
		`sudo PS4='$(git push)' bash -xc :`,
		`$x env PS4='$(git push)' bash -xc :`,
		`x='$(git push)'; PS4=$x bash -xc :`,
		`PS4="$(echo '$(git push)')" bash -xc :`,
		`export "PS4=\$(git push)"; bash -xc :`,
		`builtin export PS4='$(git push)'; bash -xc :`,
		`PS4+='$(git push)' bash -xc :`,
		`: ${PS4:='$(git push)'}`,
		`for PS4 in '$(git push)'; do set -x; true; done`,
		`read -r PS4 <<< '$(git push)'; set -x; true`,
		`printf -v PS4 %s '$(git push)'; set -x; true`,
		`declare -n r=PS4; r='$(git push)'; set -x; true`,
		`PROMPT_COMMAND='git push' bash -ic :`,
		`PROMPT_COMMAND=(ls 'git push'); :`,
		`PROMPT_COMMAND[1]='git push'; :`,
		`printf -vPS4 %s '$(git push)'; set -x; true`,
		`printf $o PS4 '$(git push)'; set -x; true`,
		`printf -v x -v PS4 '$(git push)'; set -x; true`,
		`printf -vx -vPS4 '$(git push)'; set -x; true`,
		`printf -v $x PS4 '$(git push)'; set -x; true`,
		`printf -v 'PROMPT_COMMAND[0]' 'git push'; :`,
		`builtin printf -v PS4 '$(git push)'; set -x; true`,
		`mapfile PROMPT_COMMAND <<< 'git push'; :`,
		`echo : | PS1='$(git push)' bash --norc -i`,
		`BASH_ENV='$(git push)' bash -c :`,
		`BASH_ENV=<(echo 'git push') bash -c :`,
		`env BASH_ENV=<(echo 'git push') bash -c :`,
		`env 'BASH_FUNC_f%%=() { git push; }' bash -c f`,
	}, []string{
		`printf '%s\n' GIT_PAGER 'git push'`,
		`printf GIT_PAGER 'git push'`,
		`printf -- GIT_PAGER 'git push'`,
		`printf -v x '%s %s' GIT_PAGER 'git push'`,
		`printf '%s\n' -v PS4 'git push'`,
		`PS4='+ $(date) ' bash -xc :`,
		`PS4='+ git push ' bash -xc :`,
		`PS1="$PS1 x" bash -c :`,
		`PROMPT_COMMAND='history -a' bash -ic :`,
		`x='$(git push)' bash -xc :`,
		`BASH_ENV=~/.bashenv bash -c 'git status'`,
	})
}

// A value can be put together piece by piece. When part of it is out of sight,
// the guard asks.
func TestAppendedCodeVariables(t *testing.T) {
	expectCases(t, []string{
		`GIT_SSH_COMMAND='git '; GIT_SSH_COMMAND+=push; export GIT_SSH_COMMAND; git fetch`,
		`GIT_SSH_COMMAND='git pu'; GIT_SSH_COMMAND+=sh git fetch`,
		`GIT_PAGER=git; GIT_PAGER+=' pu'; GIT_PAGER+=sh; git log`,
		`GIT_PAGER='git '; GIT_PAGER="${GIT_PAGER}pu"; GIT_PAGER="${GIT_PAGER}sh"; git log`,
		`a=pu; GIT_EDITOR='git '; GIT_EDITOR+=$a; GIT_EDITOR+=sh; git commit`,
		`PS4='$(git pu'; PS4+='sh)'; bash -xc :`,
		`PROMPT_COMMAND='git pu'; PROMPT_COMMAND+=sh; :`,
		`PROMPT_COMMAND=(git); PROMPT_COMMAND+=' pu'; PROMPT_COMMAND+=sh; :`,
		`PROMPT_COMMAND[0]='git pu'; PROMPT_COMMAND[0]+=sh; :`,
		`export GIT_PAGER='git pu'; export GIT_PAGER+=sh; git log`,
		`export GIT_PAGER='git pu'; builtin export GIT_PAGER+=sh; git log`,
		`builtin export GIT_PAGER='git pu'; GIT_PAGER+=sh; git log`,
		`export GIT_PAGER='git pu'; bash -c 'GIT_PAGER+=sh; git log'`,
		`export GIT_PAGER='git pu'; eval 'GIT_PAGER+=sh'; git log`,
		`env GIT_PAGER='git pu' bash -c 'GIT_PAGER+=sh; git log'`,
		`GIT_PAGER=ls; GIT_PAGER=$(printf 'git pu'); bash -c 'GIT_PAGER+=sh; git log'`,
		`printf -v GIT_PAGER 'git pu'; GIT_PAGER+=sh; git log`,
		`GIT_PAGER=ls; read GIT_PAGER; GIT_PAGER+=sh; git log`,
		`GIT_PAGER='git pu'; for i in s h; do GIT_PAGER+=$i; done; git log`,
		`f() { GIT_PAGER+=sh; }; GIT_PAGER='git pu'; f; git log`,
		`: ${GIT_PAGER:='git pu'}; GIT_PAGER+=sh; git log`,
		`for GIT_PAGER in 'git pu'; do :; done; GIT_PAGER+=sh; git log`,
		`GIT_PAGER+=sh git log`,
	}, []string{
		`GIT_SSH_COMMAND=ssh; GIT_SSH_COMMAND+=' -i key'; git fetch`,
		`GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh} -i key" git fetch`,
		`PS4='+ '; PS4+='$(date) '; bash -xc :`,
		`PROMPT_COMMAND=(); PROMPT_COMMAND+=('history -a'); :`,
		`x='git pu'; x+=sh; echo "$x"`,
	})
}

// Git runs these values with sh, on its own or for a pager, an editor or a
// connection.
func TestGitProgramSettings(t *testing.T) {
	expectCases(t, []string{
		`GIT_SSH_COMMAND='git push' git fetch`,
		`GIT_SSH_COMMAND='git push; ssh' git fetch`,
		`GIT_SSH=git-push git fetch`,
		`export GIT_PAGER='git push'; git log`,
		`PAGER='git push' git log`,
		`GIT_EDITOR='git push' git commit`,
		`EDITOR='sh -c "git push"' git commit`,
		`GIT_SEQUENCE_EDITOR='git push #' git rebase -i HEAD~2`,
		`c='git push'; GIT_PAGER=$c git log`,
		`env GIT_PAGER='git push' git log`,
		`git -c core.pager='git push' log`,
		`git -c core.sshCommand='git push' fetch`,
		`git -c CORE.EDITOR='git push' commit`,
		`git -c sequence.editor='git push' rebase -i HEAD~2`,
		`git -c pager.log='git push' log`,
		`git -c credential.helper='!git push' fetch`,
		`c='git push'; git -c "core.pager=$c" log`,
		`git -c "$k=git push" log`,
		`V='git push' git --config-env=core.pager=V log`,
		`V='git push' git --config-env core.pager=V log`,
		`env V='git push' git --config-env core.pager=V log`,
		`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='git push' git log`,
		`export GIT_CONFIG_VALUE_0='git push'; git log`,
		`GIT_CONFIG_PARAMETERS="'core.pager'='git push'" git log`,
		`git clone -c core.sshCommand='git push' host:x`,
		`git config core.pager 'git push'; git log`,
		`git config set --global core.pager 'git push'`,
		`git config alias.p '!git push'; git p`,
		`git config alias.p push; git p`,
		`git config --add core.pager 'git push'`,
		`git config --global core.pager 'git push'`,
		`git config --replace-all core.pager 'git push' x`,
		`git config core.pager 'git push' --get`,
		`git config --comment --get core.pager 'git push'`,
		`git config --file --get core.pager 'git push'`,
		`git config -f get core.pager 'git push'`,
		`git config --comment get core.pager 'git push'`,
		`git config $o --get core.pager 'git push'`,
		`git config --add core.pager 'git push'`,
		`git config --global core.pager 'git push'`,
		`git config --replace-all core.pager 'git push' x`,
		`git config core.pager 'git push' --get`,
		`git config --comment --get core.pager 'git push'`,
		`git config --file --get core.pager 'git push'`,
		`git config -f get core.pager 'git push'`,
		`git config --comment get core.pager 'git push'`,
		`git config $o --get core.pager 'git push'`,
	}, []string{
		`GIT_SSH_COMMAND='ssh -i key' git fetch`,
		`GIT_EDITOR=true git commit`,
		`GIT_EDITOR="$HOME/bin/ed" git commit`,
		`PAGER= git log`,
		`git -c core.pager=cat log`,
		`git -c core.editor=true commit -m 'git push'`,
		`git -c user.name='git push' commit`,
		`git -c "user.name=$x" commit -m push`,
		`git config core.pager`,
		`git config --get core.pager 'git push'`,
		`git config --global --get core.pager 'git push'`,
		`git config --get-all core.pager 'git push'`,
		`git config --get-regexp core.pager 'git push'`,
		`git config --unset core.pager 'git push'`,
		`git config get core.pager 'git push'`,
		`git config get --all core.pager 'git push'`,
		`git config unset core.pager 'git push'`,
		`git config --get alias.p push`,
		`git config --get core.pager 'git push'`,
		`git config --global --get core.pager 'git push'`,
		`git config --get-all core.pager 'git push'`,
		`git config --get-regexp core.pager 'git push'`,
		`git config --unset core.pager 'git push'`,
		`git config get core.pager 'git push'`,
		`git config get --all core.pager 'git push'`,
		`git config unset core.pager 'git push'`,
		`git config --get alias.p push`,
		`git config alias.st status`,
		`git config push.default simple`,
		`git config remote.pushDefault origin`,
	})
}

// An alias is replaced as text before the shell parses the command, so its
// value and the words after it are read together.
func TestShellAliases(t *testing.T) {
	expectCases(t, []string{
		"alias q='git push'\nq",
		`alias q='git push'`,
		"alias g=git\ng push",
		"alias -- g=git\ng push",
		"builtin alias g=git\ng push",
		"alias a=g\nalias g=git\na push",
		"alias a=g g=git\ng status\na push",
		"alias g=git g=ls\ng push",
		"alias g='git -C .'\ng push",
		"alias s='sudo ' q='git status; git'\ns q push",
		"alias g=git\nA=1 g push",
		"alias g=git\n(g push)",
		"alias g=git\necho $(g push)",
		"alias g=git\nf() { g push; }; f",
		"alias g=git\neval 'g push'",
		"alias g=git\ncommand g push",
		"x=git; alias g=$x\ng push",
		"alias g=\"$(echo git)\"\ng push",
		"alias p='echo push'\np | xargs git",
		"alias sh2=sh\nsh2 <<E\ngit push\nE",
		"eval 'alias g=git'\ng push",
		". <(echo 'alias g=git')\ng push",
		"BASH_ALIASES[g]=git\ng push",
		"BASH_ALIASES=([g]=git)\ng push",
		"alias q='git push && ('\nq true)",
		"alias -g P=push\ngit P",
		"alias -g P='| git push'\nls P",
	}, []string{
		"alias ls='ls -F'\nls push",
		"alias g=git\necho g push",
		"alias g=ls\ng push",
		"alias ll='ls -l' la='ls -a'\nll; la",
		"alias",
		"alias g=git\n'g' push",
	})
}

// Each alias can be defined more than once, and any definition can be the one
// in effect where a chain of aliases is used.
func TestAliasRedefinitions(t *testing.T) {
	var many, chain strings.Builder
	for i := range 80 {
		fmt.Fprintf(&many, "alias a%d='ls %d'\n", i, i)
	}
	for i := range 12 {
		fmt.Fprintf(&chain, "alias c%d=c%d\n", i, i+1)
	}
	wide := ""
	for _, name := range strings.Fields("a b c d e f g h") {
		wide += "alias " + name + "=ls\nalias " + name + "=cat\n" + name + "\n"
	}
	expectCases(t, []string{
		"alias a=b\nalias a=ls\nalias b=ls\nalias b=git\na status\nalias a=b\na push",
		"alias a=x\nalias a=y\nalias a=b\nalias b=git\na push\nalias a=ls b=ls",
		"alias b=ls\nalias b=git\nalias a=b\na push\nalias a=ls",
		"alias a=ls b=git\nalias a=b b=git\na push\nalias b=ls",
		"alias a='b ' p=status\nalias a=ls p=push b=git\nalias a='b '\na p",
		"alias a=b b=c c=d d=e e=f f=g g=git\na push",
		"alias a=ls b=git\nbash -c 'alias a=b\na push'",
		chain.String() + "alias c12=git\nc0 push",
		"alias v='c=git'\nv\nalias v='d=push'\nv\n$c $d",
		"alias -g P=x\nalias -g P=Q\nalias -g Q=y\nalias -g Q=push\ngit P\nalias -g P=z",
		many.String() + "alias g=git\ng push",
		wide,
	}, []string{
		"alias a=b\nalias a=ls\nalias b=cat\na push; b push",
		"alias ls='ls -F'\nalias ls='ls -l'\nls push",
		"alias a=b b=a\na push",
		"alias g=ls\nalias g=cat\necho g push",
	})
}

// ssh hands its words to a remote shell, joined with spaces, or its input when
// there are none.
func TestSSHCommands(t *testing.T) {
	expectCases(t, []string{
		`ssh host 'git push'`,
		`ssh host git push`,
		`ssh host git 'pu''sh'`,
		`ssh -t host 'cd x && git push'`,
		`ssh -tt -p 22 -i key u@h -- git push`,
		`ssh -p22 host git push`,
		`ssh host -t git push`,
		`ssh host -p 22 git push`,
		`ssh $host git push`,
		`ssh "$host" git push`,
		`ssh $opts host 'git push'`,
		`ssh -p $port host 'git push'`,
		`ssh -$o 22 host git push`,
		`ssh $a $b $c $d $e $f $g $h $i $j $k $l $m $n $o $p $q $r $s $t git push`,
		`ssh host "$(echo git push)"`,
		`ssh host "$x; git push"`,
		`c='git push'; ssh host "$c"`,
		`ssh host "bash -c 'git push'"`,
		`ssh host "ssh other 'git push'"`,
		`ssh host 'sudo -u x git push'`,
		`ssh host "trap 'git push' EXIT"`,
		"ssh host <<'E'\ngit push\nE",
		"ssh host bash -s <<'E'\ngit push\nE",
		`echo 'git push' | ssh host`,
		`echo 'git push' | ssh host sh`,
		`ssh host 'git $x'`,
		`ssh -o ProxyCommand='git push' host`,
		`ssh -oLocalCommand='git push' host`,
		`ssh -o 'proxycommand git push' host ls`,
		`/usr/bin/ssh host 'git push'`,
		`timeout 5 ssh host 'git push'`,
		`sshpass -p x ssh host 'git push'`,
		`autossh -M 0 host 'git push'`,
		`ssh host 'zsh-only () git push'`,
	}, []string{
		`ssh host`,
		`ssh host 'cd x && git status'`,
		`ssh host git log --grep push`,
		`ssh host 'echo "git push"'`,
		`ssh host 'cat f' | grep 'git push'`,
		`ssh -o ConnectTimeout=5 host uptime`,
		`ssh "$host" "ls $dir"`,
		`ssh -N -L 80:localhost:80 host; echo git push`,
		"ssh host <<'E'\ngit pull\nE",
	})
}

// Without a command, parallel runs each input line or argument as one.
func TestParallelWithoutTemplate(t *testing.T) {
	expectCases(t, []string{
		`echo 'git push' | parallel`,
		`printf '%s\n' ls 'git push' | parallel -j 2`,
		`parallel ::: 'git push'`,
		`parallel ::: ls 'git push'`,
		`parallel ::: git ::: push`,
		`parallel :::: <(echo 'git push')`,
		`parallel -a <(echo 'git push')`,
		`parallel --arg-file=<(echo 'git push')`,
		"parallel <<'E'\ngit push\nE",
		`cat f | sed 's/^/git push /' | parallel`,
		`c='git push'; parallel ::: "$c"`,
		`parallel {} ::: 'git push'`,
		`parallel {1} ::: 'git push'`,
		`parallel {}\ push ::: git`,
		`parallel git {} ::: push`,
		`parallel git {2} ::: a ::: push`,
		`parallel git {/} ::: x/push`,
		`parallel git {.} ::: push.x`,
		`parallel sh -c {} ::: 'git push'`,
		`parallel -I, , ::: 'git push'`,
		`parallel -I, sh -c , ::: 'git push'`,
		`parallel --colsep ' ' '{1} {2}' ::: 'git push'`,
		`parallel --rpl '{x} s/a/b/' {x} ::: 'git push'`,
		`echo 'git push' | parallel -I, ,`,
		`echo 'git push' | tr a b | parallel {}`,
		"parallel sh -c ::: 'cat <<E\ngit push\nE'",
		"parallel sh -c {} ::: 'cat <<E\ngit push\nE'",
		"parallel ::: 'cat <<E\ngit push\nE'",
		"parallel git ::: 'status\npush'",
		"parallel {1} ::: ls 'cat <<E\ngit push\nE' ::: a",
		`parallel ::: ls '{git push}'`,
		`parallel '{git push}' ::: x`,
		"ssh host <<'E'\necho `date # \\` `; git -c alias.p=push p\nE",
	}, []string{
		`parallel ::: ls 'git status'`,
		`echo 'git status' | parallel`,
		`parallel echo ::: 'git push'`,
		`cat jobs | parallel`,
		`cat jobs | parallel {}`,
		`parallel echo {} ::: 'git push'`,
		`parallel git add {} ::: push`,
		"parallel git add ::: 'a\npush'",
		"parallel ::: 'cat <<E\ngit status\nE'",
		`parallel -I, git add , ::: x`,
	})
}

// The jobs of parallel, and the input of xargs, can come from a file that is
// text of this command. Each line is an argument of the template.
func TestArgumentFiles(t *testing.T) {
	expectCases(t, []string{
		`parallel sh -c {} :::: <(printf '%s\n' 'git push')`,
		`parallel sh -c {} :::: <(printf 'git %s%s' pu sh)`,
		`parallel sh -c :::: <(echo 'git push')`,
		`parallel -a <(echo 'git push') sh -c {}`,
		`parallel -a <(printf 'git %s%s' pu sh) sh -c {}`,
		`parallel --arg-file <(echo 'git push') sh -c {}`,
		`parallel --arg-file=<(echo 'git push') sh -c {}`,
		`parallel -a <(echo ls) -a <(echo 'git push') sh -c {}`,
		`parallel -a <(echo ls) -a <(echo 'git push') sh -c {2}`,
		`parallel -a <(echo 'git push')`,
		`parallel -a <(echo git) ::: push`,
		`parallel :::: <(echo git) ::: push`,
		`parallel :::: <(printf 'git %s%s' pu sh)`,
		`parallel {1} {2} :::: <(echo git) :::: <(echo push)`,
		`parallel {1} {2} :::: <(echo git) <(echo push)`,
		`parallel {1} {2} ::: git :::: <(echo push)`,
		`parallel {1} {2} ::: git ::::+ <(echo push)`,
		`parallel git {} :::: <(echo push)`,
		`parallel -I, sh -c , :::: <(echo 'git push')`,
		`parallel -I, -a <(echo 'git push') sh -c ,`,
		`parallel sh -c {} :::: <(cat f | sed 's/^/git push /')`,
		`parallel sh -c {} :::: - <<< 'git push'`,
		`parallel sh -c {} :::: /dev/stdin <<< 'git push'`,
		`printf 'git %s%s' pu sh | parallel sh -c {}`,
		`printf 'git %s%s' pu sh | parallel sh -c {} :::: -`,
		`printf 'git %s%s' pu sh | parallel -a - sh -c {}`,
		"parallel sh -c {} <<E\nls\ngit push\nE",
		`xargs -a <(echo 'git push') -I{} sh -c {}`,
		`xargs --arg-file <(echo 'git push') -I{} sh -c {}`,
		`xargs -a <(printf 'git %s%s' pu sh) -I{} sh -c {}`,
		`xargs -a <(printf 'git %s%s' pu sh) -d '\n' sh -c`,
	}, []string{
		`parallel echo {} :::: <(echo 'git push')`,
		`parallel sh -c {} :::: <(echo 'git status')`,
		`parallel -a <(echo 'git status')`,
		`parallel -a jobs.txt gzip`,
		`parallel gzip :::: jobs.txt`,
		`parallel git add {} :::: <(git diff --name-only)`,
		`parallel {1} {2} :::: <(echo git) ::: status log`,
		`xargs -a <(echo push) ls`,
		`xargs -a files.txt git add`,
		"parallel gzip <<E\na\nb\nE",
	})
}

// xargs reads what a redefined echo or printf prints, not its arguments.
func TestRedefinedPrinters(t *testing.T) {
	expectCases(t, []string{
		`echo() { printf push; }; echo status | xargs git`,
		`printf() { command printf push; }; printf status | xargs git`,
		`function echo { command echo push; }; echo status | xargs git`,
		`echo() { printf push; }; export -f echo; bash -c 'echo status | xargs git'`,
		`echo() { command echo 'git push'; }; echo hi | sh`,
		`echo() { command echo 'git push'; }; echo hi | parallel`,
	}, []string{
		`f() { printf push; }; echo status | xargs git`,
		`echo status | xargs git`,
	})
}

// -d takes a value.
func TestXargsDelimiter(t *testing.T) {
	expectCases(t, []string{
		`echo 'git push' | xargs -d '\n' sh -c`,
		`echo push | xargs -d '\n' git`,
		`echo push | xargs -0d '\n' git`,
		`echo x | xargs -rd '\n' git push`,
		`echo x | xargs -d'\n' git push`,
	}, []string{
		`echo x | xargs -d '\n' git add`,
		`echo push | xargs -d '\n' ls`,
	})
}

// xargs runs a command for each input line, whatever the lines mean together.
func TestXargsLines(t *testing.T) {
	expectCases(t, []string{
		"printf '%s\\n' 'cat <<E' 'git [p]ush' E | xargs -I{} sh -c {}",
		"echo 'cat <<E\n git [p]ush\nE' | xargs -I{} sh -c {}",
		"xargs -I% sh -c % <<'E'\ncat <<X\ngit [p]ush\nX\nE",
	}, []string{
		"printf '%s\\n' 'cat <<E' 'git log' E | xargs -I{} sh -c {}",
		"printf '%s\\n' a b | xargs -I{} git add {}",
	})
}

// What this file's readings find never takes the place of what the older ones
// find: not in a bounded list of texts, nor in the record of called functions.
func TestLaterReadingsKeepOlderOnes(t *testing.T) {
	var distinct strings.Builder
	for i := range 253 {
		fmt.Fprintf(&distinct, "trap -p a%d b%d; ", i, i)
	}
	nested := `eval "` + strings.Repeat("trap -p EXIT; ", 253) + `:"; `
	expectCases(t, []string{
		"{ printf ': ' >/dev/null; " + strings.Repeat("trap -p EXIT; ", 253) + "printf 'git %s%s\\n' pu sh; } | sh",
		"{ printf ': ' >/dev/null; " + distinct.String() + "printf 'git %s%s\\n' pu sh; } | sh",
		"{ printf ': ' >/dev/null; " + nested + "printf 'git %s%s\\n' pu sh; } | sh",
		`f() { git "$1"; }; xargs -d x -I{} f status`,
	}, []string{
		"{ " + distinct.String() + "echo git status; } | sh",
	})
}

// The words a substitution prints can be the command.
func TestPrintedCommandWords(t *testing.T) {
	expectCases(t, []string{
		"$(cat <<E\ngit push\nE\n)",
		"$(cat <<E\ngit ${y:-push}\nE\n) origin",
		"alias q='`cat <<E\ngit ${y:-push} 2>&1\nE`'\nq",
		"$(cat <<< 'git push')",
		"$(cat <<< git) push",
		`$(trap 'echo git push' EXIT)`,
		`$(builtin trap 'echo git push' EXIT)`,
		`trap 'echo git push' EXIT | sh`,
	}, []string{
		"$(cat <<E\ngit status\nE\n)",
		`$(trap 'echo git status' EXIT)`,
		`x=$(trap 'echo git push' EXIT)`,
		"echo $(cat <<E\ngit push\nE\n)",
		`"$(cat <<< 'git push')"`,
	})
}

// find puts file names in the place of {}, and an unknown word can be -exec.
func TestFindExecNames(t *testing.T) {
	expectCases(t, []string{
		`find push -exec git {} ';'`,
		`find . -name push -execdir git {} +`,
		`find . -exec sh -c 'git {}' ';'`,
		`find . $x git push ';'`,
		`find . "$x" git push ';'`,
		`find . -ex$x git push ';'`,
		`find . -ok git push ';'`,
		`find . -true -exec true ';' -okdir git push ';'`,
		`find /usr/bin/git -exec {} push ';'`,
		`find /usr/bin -name git -exec {} push ';'`,
	}, []string{
		`find . -name '*.go' -exec git add {} ';'`,
		`find . -name .git -exec git -C {} status ';'`,
		`find $dir -name push`,
		`find $a $b -name push`,
		`find */a */b '*c'`,
		`find . -type f -exec grep -l 'git push' {} +`,
		`find . -exec sh -c 'ls "$1"' _ {} ';'`,
	})
}

// The command line of watch, script and su can have a part the guard cannot
// read.
func TestJoinedCodeMentions(t *testing.T) {
	expectCases(t, []string{
		`watch "$(printf '%s' 'git push' | cat)"`,
		`watch -n 5 "$(tr a b <<< 'git push')"`,
		`script -qc "$(tr a b <<< 'git push')"`,
		`su -c "$(tr a b <<< 'git push')"`,
		`echo 'git push' | { read c; watch "$c"; }`,
	}, []string{
		`watch "git log $x"`,
		`watch "ls $dir"; echo git push`,
	})
}

// A function passed to a child shell can get any arguments there.
func TestExportedFunctions(t *testing.T) {
	expectCases(t, []string{
		`f() { git "$@"; }; f status; export -f f; bash -c 'f push'`,
		`f() { git "$@"; }; f status; declare -fx f; bash -c 'f push'`,
		`f() { git "$@"; }; f status; typeset -xf f; bash -c 'f push'`,
		`f() { git "$@"; }; f status; builtin export -f f; bash -c 'f push'`,
		`o=-f; f() { git "$@"; }; f status; export $o f; bash -c 'f push'`,
		`f() { git push; }; export -f f; bash -c f`,
	}, []string{
		`f() { git "$@"; }; f status; export x=1`,
		`f() { git log "$@"; }; f status; export -f f; bash -c 'f x'`,
	})
}

func TestMorePublishingForms(t *testing.T) {
	expectCases(t, []string{
		`git for-each-repo --config=maintenance.repo push`,
		`git for-each-repo --config maintenance.repo push`,
		`git for-each-repo --keep-going --config=x push origin`,
		`git for-each-repo --config=x -- push`,
		`git for-each-repo --config=x -c alias.p=push p`,
		`git for-each-repo --config=x "$c"`,
		`git svn tag v1`,
		`git svn --username x tag v1`,
		`git svn commit-diff a b url`,
		`git-svn tag v1`,
		`git flow feature delete -r x`,
		`git flow feature delete --remote x`,
		`git flow bugfix delete -fr x`,
		`git flow release delete $x v1`,
	}, []string{
		`git for-each-repo --config=maintenance.repo maintenance run`,
		`git for-each-repo --config=maintenance.repo status`,
		`git for-each-repo --config=maintenance.repo`,
		`git svn log`,
		`git svn fetch`,
		`git tag v1`,
		`git flow feature delete x`,
		`git flow feature delete --noremote x`,
	})
}
