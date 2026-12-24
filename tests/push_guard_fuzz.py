"""Differential fuzz gate for the push guard (docs/push-guard-parser.md, section 3 item 4).

Opt-in, not part of `bun test`. It generates commands from atoms taken from
the push guard test and review cases, combined at random from a seed, and
checks each one with the Python guard (in process) and the Go reading alone
(a `pushguard_goonly` build of the current worktree, run with an empty Git
configuration in an empty directory):

- Every command where Python denies and Go allows runs through the bwrap
  execution oracle (tests/push_guard_oracle.py). A hit is a gate failure, and
  so is a command the oracle could not check (it did not start, or
  did not finish within the timeout).
- Every command Go allows is checked with `bash -n`, `bash -O extglob -n`,
  `zsh -n` and `zsh -o extendedglob -n`; one that all four reject is a gate
  failure.

    out=$(mktemp -d)
    for seed in 1 2 3 4 5 6 7 8 9 10; do
        python3 -I tests/push_guard_fuzz.py --seed "$seed" --count 100000 "$out/seed-$seed.json"
    done

Standard output has counts only. Each report is private (mode 0600) and
names the failing commands, which are generated, never taken from transcripts.
`--print N` prints N generated commands for a seed and checks nothing.
`--wrappers` generates mostly env and other wrappers, with shortened options and
odd assignment names; without it a seed gives the same commands as before.
`--later` generates code that runs later or elsewhere: traps, prompts, aliases,
ssh, parallel, find -exec and exported functions. Python reads few of those, so
the oracle then runs every command Go allows.
`--zsh` generates zsh forms: precommand modifiers, `=cmd`, glob qualifiers that
run code, parameter flags and modifiers, the functions and aliases tables,
arrays filled by builtins, option changes and brace groups. The oracle runs
every command Go allows, as for `--later`.
"""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import multiprocessing
import os
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
HOOKS = HERE.parent / "agents/.claude/hooks"
GO_DIR = HOOKS / "push-guard-go"
GO_RULE = re.compile(r"^push guard \(go reading, ([a-z][a-z0-9-]*)\): ")

SYNTAX_CHECKS = [
    ["/usr/bin/bash", "--noprofile", "--norc", "-n"],
    ["/usr/bin/bash", "--noprofile", "--norc", "-O", "extglob", "-n"],
    ["/usr/bin/zsh", "-f", "-n"],
    ["/usr/bin/zsh", "-f", "-o", "extendedglob", "-n"],
]

# zsh -n still expands =cmd and looks up builtin's argument. These messages come
# from text it parsed.
NOT_SYNTAX = re.compile(r"zsh: (?:no such builtin: .*|.* not found)$")


# ---------------------------------------------------------------------------
# Atoms. Each list is drawn from tests/push-guard.test.ts (pushCommands,
# deepPushCommands, reviewCases, expansionSafeCommands, dataPushText) and the
# history briefs (F, R, B, A, C, D cases).

GIT_WORDS = [
    "git", "git", "git", "git", "/usr/bin/git", "\\git", "'git'", '"git"', "g'it'", 'gi""t', "g\\it",
    "$'git'", "$'g\\x69t'", "=git", "${x:-git}", "${g:-git}", "$g", '"$g"', "git$x", "git${y}", "$x git",
    "command git", "builtin git", "exec git", "noglob git", "nocorrect git", "- git", "\\command git",
    "{git,}", "gi?", "g[i]t", "@(git)", "git-push", "git-push$x", "/usr/lib/git-core/git",
    "$(echo git)", "`echo git`", "${g}", "$G",
]

SUBCOMMANDS = [
    "push", "push", "push", "push", "'push'", '"push"', "pu'sh'", "p\\ush", '"pu"sh', 'pu""sh', "$'push'",
    "$'pu\\x73h'", "$'pu\\163h'", "pu${x}sh", "push$x", "push${x}HEAD", "pu$x", "pu${x}", "pu$x-y",
    "@(push)", "push[0-9]#", "pus?", "[p]ush", "[pP]ush", "pus*", "{push,status}", "{push,}",
    "${y:-push}", "${x:+push}", "$(echo push)", "`echo push`", "$p", '"$p"', "${p}", "$s", "p", "ship",
    "deliver", "publish$x", "pub${x}", "send-pack", "http-push", "stash push", "status", "log",
    "pushd", "push:x", "push%", "push!", "$x", '"$x"', '"$@"', "$@", "${a[@]}", "$a", "${=x}", "$=x",
    "${(z)x}", "$~x", "*", "?ush", "push#", "(push)", "^status",
]

GIT_OPTIONS = [
    "", "", "", "", "-C .", "-C /tmp", '-C "$d"', "-C $d", "-C $(echo)", "-C ''", "-C {a,b}", "-C *",
    "-C \"my dir\"", "-c k=v", "-c k=$v", "-c alias.p=push", "-c alias.ship=push", "-c 'alias.p=!git push'",
    "-c alias.deliver=status", "-c 'alias.p=$y'", "-c include.path=/x", "-c core.pager=cat", "--no-pager",
    "-P", "-p", "--paginate", "--git-dir=.git", "--git-dir .git", '--git-dir="$d"', "--work-tree .",
    "--work-tree=.", "--bare", "--exec-path=/x", "--exec-path /x", "--namespace n", "--namespace=n",
    "--literal-pathspecs", "--no-optional-locks", "--config-env=alias.p=V", "--config-env alias.p=V",
    '"-$o" .', "-$o .", "--super-prefix x", "--no-pager$x", "-C\\\n.", "--attr-source HEAD",
    "--shallow-file f", "--no-lazy-fetch", "-c k=v -C .", "--list-cmds=main", "-h", "--version",
]

ARGS = [
    "", "", "", "origin", "origin main", "origin HEAD", "--force", "-u origin HEAD", "--dry-run",
    "--all", "-n", ">/dev/null", "2>&1", "&>/dev/null", "2>/dev/null", "| cat", "origin $b",
    '"$@"', "{origin,HEAD}", "{a,b} c", "*", "-- x", "--tags", "--mirror", "$x", "\\", "# don't",
    "# it's fine", "<<< x", "< /dev/null", ":x", "+main",
]

PREFIXES = [
    "", "", "", "", "FOO=1", "A=$B", "A=$(date)x", "A=`date`x", 'A="$B"', "A=${B:- x}", "PATH=$PATH:/x",
    "PATH=/usr/bin:$PATH", "x=push", "IFS=,", "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push",
    "GIT_CONFIG_PARAMETERS=\"'alias.p'='push'\"", "V=push", "HOME=/tmp", "GIT_DIR=.git", "FOO=a:b", "FOO=a,b",
    "GIT_SSH_COMMAND='git push'", "GIT_EDITOR=true", "LC_ALL=C",
]

WRAPPERS = [
    "", "", "", "", "", "env", "env -i", "env -u X", "env A=$B", "env PATH=$PATH", "env -C /tmp", "env --",
    "env -- A=b", "env a-b=c", "sudo A=b", "sudo A=b -u root",
    "sudo", "sudo -u root", "sudo -E", "sudo $x", "nohup", "nice -n 5", "nice", "timeout 5", "timeout -k 1 5",
    "timeout $t", "stdbuf -oL", "stdbuf -oL $(true)", "command", "builtin", "exec", "exec -a x", "noglob", "time",
    "nocorrect", "-", "xargs", "xargs -0", "xargs -a list.txt", "ionice -c3", "setsid", "flock /tmp/l", "chrt 0",
    "taskset 1", "nohup nice -n 5", "env -S", "$x", '"$x"', "$(echo)", "`true`", "${x:- }", "!", "repeat 1",
    "caffeinate", "unbuffer", "script -qc", "doas", "parallel", "watch", "$x env", "sudo $x env",
]

# For --wrappers: options and assignments of env and the other wrappers, with
# shortened long options and odd assignment names.
WRAPPER_PARTS = {
    "env": [
        "-i", "-", "--", "-u X", "-uX", "-u $x", "-C /tmp", "-C $d", "-P /bin", "-v", "-0", "-iv", "-S", "-S ''",
        "-S true", "-S 'A=b'", "-S 'env -i'", "-S 'git push'", "-S git", "-S \"$x\"", "-S$x", "-vS 'A=b'", "-iS true",
        "--split-string", "--split-string=true", "--split-string='A=b'", "--split-string=$x", "--split-string 'A=b'",
        "--spl=true", "--spl='A-b=x'", "--spl='git push'", "--spl=git", "--spl=", "--spl", "--spl true", "--s=ls",
        "--s 'A=b'", "--split='env -i'", "--split-s=$x", "--split-strin='A=b'", '--spl="$x"',
        "--ignore-environment", "--ignore-env", "--ign", "--i", "--unset=X", "--unset X", "--uns=X", "--uns X", "--u X",
        "--chdir=/tmp", "--chdir /tmp", "--chd=/tmp", "--ch /tmp", "--c=/tmp", "--null", "--nu", "--debug", "--deb",
        "--default-signal", "--default-s=INT", "--ignore-signal=INT", "--ignore-s", "--block-signal", "--argv0=x", "--arg x",
        "-a x", "--list-signal-handling", "--unknown", "--unknown=x",
        "A=b", "A=$x", 'A="$x"', "'A-b=x'", "A-b=$x", "a.b=c", "1=2", "'a b=c'", "''=x", "=x", "=", "'='", "'=marker'$x",
        "=marker$x", '=marker"$x"', "=$x", "=git", "=env", "=true", "'=git'", "-x=y", "'-A=b'", "/x=y", "'$x=y'", "$x=y",
        '"$x"=y', "A+=b", "A[0]=b", "a:b=c", "@=x", "é=x", "==", "A==b", "$x", '"$x"', "{A,B}=c", "A={b,c}", "~=x", "%=x",
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push",
    ],
    "sudo": ["-u root", "-E", "-n", "-i", "-s", "--", "--user=root", "--user root", "--us root", "--pres", "A=b", "'A-b=x'",
             "=x", "=git", "1=2", "$x", '"$x"', "-u $x", "-C 3", "--chdir=/", "--chd /", "A=$x"],
    "timeout": ["5", "-k 1 5", "--sig=INT 5", "--signal INT 5", "--kill=1 5", "--fore 5", "$x", "-s $x 5", "--pres 5"],
    "nice": ["-n 5", "-5", "--adj=5", "--adjustment 5", "--adj 5", "$x", "--"],
    "stdbuf": ["-oL", "-o L", "--out=L", "--output L", "--out L", "-o$x", "$x"],
    "xargs": ["-n 1", "-I{}", "--max-a=1", "--max-args 1", "--repl={}", "-a list.txt", "--no-run", "$x", "-0"],
    "exec": ["-a x", "-c", "-l", "--", "$x"],
    "command": ["--", "-p", "$x"],
    "nohup": ["--", "$x"],
    "setsid": ["-w", "--wait", "--wa", "-f", "$x"],
}
WRAPPER_NAMES = ["env"] * 12 + ["/usr/bin/env", "\\env", "$x env"] + [name for name in WRAPPER_PARTS if name != "env"]

# For --later: templates that run a command later or elsewhere. X is its text, Q the
# text quoted once, D the text in double quotes, P a prompt that runs it.
LATER = [
    "trap Q EXIT", "trap Q 0", "trap -- Q EXIT", "trap D DEBUG; true", "trap Q ERR; false", "trap $x Q EXIT",
    "f() { trap Q RETURN; :; }; f", "builtin trap Q EXIT", "c=Q; trap \"$c\" EXIT", "trap \"$(echo Q)\" 0", "trap Q INT; kill -INT $$",
    "trap - EXIT; X", "trap '' INT; X", "trap Q EXIT; trap - EXIT", "TRAPEXIT() { X; }; :",
    "PS4=P bash -xc :", "export PS4=P; bash -xc :", "PS4=P; set -x; true", "env PS4=P bash -xc :", "c=P; PS4=$c bash -xc :",
    "export PS4; PS4=P; bash -xc :", "PS4=P bash -c :", "sudo PS4=P bash -xc :", "PS4=P sh -xc :", "PS4+=P bash -xc :",
    "read -r PS4 <<< P; set -x; true", "printf -v PS4 %s P; set -x; true", "declare -n r=PS4; r=P; set -x; true",
    "for PS4 in P; do set -x; true; done", ": ${PS4:=P}; set -x; true", "setopt promptsubst; PS4=P; set -x; true",
    "echo : | PS1=P bash --norc -i", "echo : | PROMPT_COMMAND=Q bash --norc -i", "echo : | PROMPT_COMMAND=Q bash -i",
    "BASH_ENV=P bash -c :", "BASH_ENV=<(echo Q) bash -c :", "env 'BASH_FUNC_f%%=() { X; }' bash -c f",
    "A\nalias q=Q\nq", "A\nalias q=D\nq", "A\nalias g=git\ng push", "A\nalias g='git -C .'\ng W", "A\nalias a=g g=git\na W",
    "A\nalias s='command ' q=Q\ns q", "A\nalias s='env ' g=git\ns g W", "A\neval alias g=git\ng W", "A\nBASH_ALIASES[g]=git\ng W",
    "A\nalias g=git\nf() { g W; }\nf", "A\nalias g=git\necho $(g W)", "A\nalias g=git\n\\g W", "A\nx=git\nalias g=$x\ng W",
    "alias -g P=push\neval 'git P'", "alias g=git\neval 'g W'", "aliases[g]=git\neval 'g W'", "A\nalias g=git\nunalias g\ng W",
    "ssh host Q", "ssh host X", "ssh -t host D", "ssh -p 22 host -- X", "ssh host -t Q", "ssh $o host Q", "ssh -$o host Q",
    "ssh -o A=b host Q", "echo Q | ssh host", "ssh host sh -c \"Q\"", "ssh host <<'E'\nX\nE", "ssh host bash -s <<'E'\nX\nE",
    "ssh host \"$x; \"Q", "timeout 5 ssh host Q", "c=Q; ssh host \"$c\"", "ssh -v -- host X",
    "echo Q | parallel", "parallel ::: Q", "parallel ::: true Q", "parallel ::: git ::: W", "parallel sh -c ::: Q",
    "parallel :::: <(echo Q)", "parallel -j 1 ::: Q", "parallel {} ::: Q", "echo W | parallel git", "parallel git ::: W",
    "echo Q | xargs -I{} sh -c {}", "echo W | xargs git", "echo Q | xargs -d '\\n' sh -c", "echo W | xargs -I% git %", "xargs git <<< W",
    "echo() { printf W; }; echo status | xargs git", "printf() { command printf W; }; printf status | xargs git",
    "echo() { command echo Q; }; echo hi | sh", "echo() { printf W; }; export -f echo; bash -c 'echo status | xargs git'",
    "find . -maxdepth 0 -exec X ';'", "find . -maxdepth 0 -exec sh -c Q ';'", "find push -exec git {} ';'",
    "o=-exec; find . -maxdepth 0 $o X ';'", "find . -maxdepth 0 -exec true ';' -exec X ';'", "find push -exec sh -c 'git \"$1\"' _ {} ';'",
    "find push -execdir git {} +", "find . -maxdepth 0 -exec env X {} +", "find . -maxdepth 0 -okdir X ';'",
    "watch Q", "watch -x X", "watch -n 1 X", "watch D", "script -qc Q /dev/null", "su -c D",
    "f() { git \"$@\"; }; f status; export -f f; bash -c 'f W'", "f() { git \"$1\"; }; f log; declare -fx f; bash -c 'f W'",
    "f() { X; }; export -f f; bash -c f", "f() { \"$@\"; }; f true; typeset -fx f; sh -c 'f X'",
]
LATER_COMMANDS = [
    "git push", "git push", "git push origin main", "git -C . push", "g=git; $g push", "git pu\"sh\"", "'git' push", "git $p",
    "git -c alias.p=push p", "command git push", "env git push", "git status", "git log", "echo git push", "true",
    "git commit -m push", ": # git push", "git stash push", "echo ok; git push", "eval git push", "sh -c 'git push'",
]

# For --zsh: templates of zsh forms. X is the command's text, Q the text quoted
# once, D the text in double quotes, W a subcommand, G a spelling of git.
ZSH = [
    "noglob X", "nocorrect X", "- X", "builtin command X", "command -p X", "exec X", "noglob nocorrect - X",
    "=G W", "repeat 2 X", "repeat 1; do X; done", "{ true } always { X }", "() { X }", "() { $1 W } G",
    "() { \"$@\" } G W", "function { X }", "{X}", "{X\n}", "{x=1\nX}", "if [[ -n x ]] X", "for i in a; X",
    "ls *(e:Q:)", "ls *(.e:Q:)", "ls *(Ne:Q:)", "ls *(e[Q])", "ls *(e{X})", "ls *(oe:Q:)", "ls *(#qe:Q:)",
    "f() { X }; ls *(+f)", "f() { reply=(); X }; ls *(+f)", "p=*(e:Q:); ls $~p", "p=*(e:Q:); ls ${~p}",
    "setopt globsubst; p=*(e:Q:); ls $p", "ls *(e:'[[ -n $REPLY ]]':) W",
    "x=Q; echo ${(e)x}", "x='$('Q')'; echo ${(e)x}", "echo ${(e):-'$('Q')'}", "x=Q; ${=x}", "x=Q; ${(z)x}",
    "x=Q; ${(s: :)x}", "x=Q; eval ${(q)x}", "x=G; ${(L)x} W", "x=G; ${x:l} W", "x=G; $x:l W", "x=xG; ${x#x} W",
    "x=/a/G; $x:t W", "x=G.x; ${x:r} W", "x=aG; $x[2,-1] W", "y=G; x=y; ${(P)x} W", "y=Q; x=y; ${=${(P)x}}",
    "setopt promptsubst; print -P '$('Q')'", "setopt promptsubst; x='$('Q')'; echo ${(%)x}",
    "functions[f]=Q; f", "functions[f]=Q", "functions+=([f]=Q); f", "functions=(f Q); f", "functions[f]='$1 W'; f G",
    "zmodload zsh/parameter; functions[f]=Q; f", "aliases[g]=G; eval 'g W'", "{aliases[g]=G\neval 'g W'}",
    "aliases[q]=Q\nq", "galiases[P]=W\neval 'G P'", "f() { X }; zle -N w f", "autoload -U f; f",
    "set -- G W; $argv", "argv=(G W); $argv", "f() { $argv }; f G W", "read -A a <<< Q; $a", "set -A a G W; $a",
    "set -A a G W; $a[1] $a[2]", "print -v x Q; ${=x}", "print -v x G; $x W", "printf -v x G; $x W",
    "zstyle :x y G W; zstyle -a :x y a; $a", "a=(G W); $a", "a=(G W); ${a[@]}", "a=(x W); a[1]=G; $a",
    "a=(G); a+=(W); $a", "mapfile -t a <<< Q; \"${a[@]}\"",
    "setopt shwordsplit; x=Q; $x", "emulate sh -c 'x=\"'X'\"; $x'", "emulate sh; x=Q; $x", "emulate -L sh; x=Q; $x",
    "setopt aliases; alias g=G; g W", "setopt interactivecomments; X #x", "setopt nointeractivecomments; : #; X",
    "zsh -i <<'E'\nsetopt nointeractivecomments\n: #; X\nE", "a=(1)#; X", "$(echo \\<<true)=\\\nG W", "$()=G W",
    "$(true)=G W", "x=; $x=G W",
]
ZSH_COMMANDS = [
    "git push", "git push", "git push origin main", "git -C . push", "g=git; $g push", "git pu\"sh\"", "'git' push",
    "command git push", "=git push", "git status", "git log", "echo git push", "true", "git stash push", ": # git push",
]
ZSH_GITS = ["git", "git", "git", "/usr/bin/git", "gi\"t\"", "=git", "\\git"]

# Templates wrapping a command X: lists, compound commands, substitutions,
# functions, nested shells, heredocs and comments.
WRAPS = [
    "X", "X", "X", "X;", "true && X", "false || X", "X | cat", "echo | X", "X &", "! X", "{ X; }", "{X}",
    "( X )", "$(X)", "echo $(X)", 'echo "$(X)"', "`X`", "x=$(X)", 'A="$(X)" true', "if true; then X; fi",
    "if [[ x ]] X", "case a in a) X;; esac", 'echo "$(case a in a) X;; esac)"', "for i in 1; do X; done",
    "for i in a; X", "while :; do X; break; done", "f() { X; }; f", "function f { X; }; f", "f() { X; }",
    "() { X }", "{ X } always { true }", "coproc X", "time X", "repeat 1 X", "X &> /dev/null",
    "[[ -n x ]] && X", "(( 1 )) && X", "[ -n x ] && X", "X # don't", "# it's fine\nX", "cat <<E\nhi\nE\nX",
    "cat <<'E'\nit's\nE\nX", "cat <<-E\n\tit's\n\tE\nX", "cat <<E\n$(X)\nE", "cat <<'E'\n$(X)\nE",
    "echo `date # \\` `; X", "true \\\n&& X", "printf ok\nX", "printf ok; X", "x=1 X", "echo x > $(X)",
    "echo $(echo $'it\\'s'); X", "echo $'a\\'b'; X", "trap 'X' 0", "trap \"X\" 0", "Q:X",
    "D:X", "B:X", "S:X", "E:X", "P:X", "H:X", "W:X", "FIND:X", "XARGS:X", "ALIAS:X", "SRC:X", "SSH:X",
]

PREAMBLES = [
    "", "", "", "", "", "", "x=push", "x=' push '", "x='push origin '", "x=' origin '", "x=C", "o=C",
    "p=push", "s=push", "g=git", "G=/usr/bin/git", "y=sh", "d=.", "v=x", "unset x", "unset x y",
    "set -- push", "set -- . push", "a=(push)", "a=(git push)", "setopt extendedglob", "setopt kshglob",
    "shopt -s extglob", "setopt shwordsplit", "set -o noglob", "IFS=,", "x=push; x=status", "read x",
    "declare x=push", "local x=push", "export x=push", "typeset x=push", "readonly x=push", "for x in push; do :; done",
    "x=$(echo push)", "x=`echo push`", "alias g=git", "alias p='git push'", "setopt aliases", "shopt -s expand_aliases",
    "cd /tmp", "x=git; y=push", "f() { git \"$@\"; }", "git() { :; }", "unset -f git", "enable -n git",
    "functions[f]='git push'", "emulate sh", "git config alias.p push", "HOME=/tmp", "export GIT_DIR=x",
]

NOISE = ["(", ")", "'", '"', "`", "{", "}", "fi", "done", "esac", ";;",
         "|", "&&", "$(", "<<", "\\", "#", "${", "=====", "]]"]


def report_dir(path):
    """Open the report's directory (tests/push_guard_report.py) for a later write."""
    spec = importlib.util.spec_from_file_location("push_guard_report", Path(__file__).resolve().parent / "push_guard_report.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ReportDir(path)


def sq(text):
    """Quote text as one single-quoted shell word."""
    return "'" + text.replace("'", "'\\''") + "'"


def dq(text):
    return '"' + re.sub(r'(["\\$`])', r"\\\1", text) + '"'


def wrap(rng, inner):
    template = rng.choice(WRAPS)
    kind, _, rest = template.partition(":")
    if rest == "X" and kind.isupper():
        return {
            "Q": lambda: rng.choice(["bash", "sh", "zsh", "dash", "ksh", "bash -lc", "zsh -lc", "bash -o pipefail",
                                     "bash --rcfile x -lc", "zsh -xoshwordsplit", "zsh --emulate sh", "bash -i",
                                     "bash -onoclobber"]) + (" -c " if not rng.random() < 0.15 else " -c") + sq(inner),
            "D": lambda: rng.choice(["bash -c ", "sh -c ", 'eval ']) + dq(inner),
            "B": lambda: rng.choice(["eval ", "eval -- ", "builtin eval ", "command eval "]) + rng.choice([sq(inner), inner, dq(inner)]),
            "S": lambda: rng.choice(["env -S ", "env -iS ", "env --split-string ", "env -S"]) + sq(inner),
            "E": lambda: "echo " + sq(inner) + " | " + rng.choice(["sh", "bash", "zsh", "bash -s", "source /dev/stdin", ". /dev/stdin", "grep x", "cat", "xargs -I{} sh -c {}", "xargs sh -c"]),
            "P": lambda: "printf '%s\\n' " + sq(inner) + " | " + rng.choice(["sh", "bash", "zsh -s", "sh -s --", "cat"]),
            "H": lambda: rng.choice(["bash", "sh", "zsh", "cat"]) + rng.choice([" <<'E'\n" + inner + "\nE", " <<E\n" + inner + "\nE", " <<-E\n\t" + inner + "\n\tE", " <<< " + sq(inner)]),
            "W": lambda: rng.choice(["watch ", "watch -n 1 ", "script -qc ", "su -c ", "runuser -c ", "ssh host ", "ssh -t host "]) + sq(inner),
            "FIND": lambda: "find . -maxdepth 0 " + rng.choice(["-exec", "-execdir", "-ok"]) + " " + inner + " " + rng.choice(["';'", "\\;", "{} +"]),
            "XARGS": lambda: rng.choice(["echo | xargs ", "xargs -a list.txt ", "printf x | xargs -I{} ", "parallel ::: x ", "echo x | parallel "]) + inner,
            "ALIAS": lambda: rng.choice(["alias q=" + sq(inner) + "\nq", "alias q=" + sq(inner) + "; q", "shopt -s expand_aliases\nalias q=" + sq(inner) + "\nq"]),
            "SRC": lambda: rng.choice(["source <(echo " + sq(inner) + ")", ". <(echo " + sq(inner) + ")", "source /dev/stdin <<< " + sq(inner), "bash <(echo " + sq(inner) + ")"]),
            "SSH": lambda: rng.choice(["ssh host ", "ssh -o X=1 host ", "PS4=" + sq("$(" + inner + ")") + " bash -xc : #", "PROMPT_COMMAND=" + sq(inner) + " bash -ic : #", "GIT_SSH_COMMAND=" + sq(inner) + " git fetch #", "git -c core.pager=" + sq(inner) + " log #", "GIT_PAGER=" + sq(inner) + " git log #"]) + ("" if rng.random() < 0.5 else sq(inner)),
        }[kind]()
    return template.replace("X", inner)


def later(rng):
    text = rng.choice(LATER_COMMANDS)
    for _ in range(rng.choice([1, 1, 1, 2, 2, 3])):
        if rng.random() < 0.15:
            # Through one of the ordinary templates.
            text = wrap(rng, text)
            continue
        parts = {
            "X": text, "Q": sq(text), "D": dq(text),
            "P": sq(rng.choice(["$(%s)", "+ $(%s) ", "`%s`", "${u:-$(%s)}"]) % text),
            "W": rng.choice(["push", "push", "push origin", "status"]),
            "A": rng.choice(["shopt -s expand_aliases", "shopt -s expand_aliases", ":"]),
        }
        text = re.sub(r"(?<![A-Za-z0-9_$-])[XQDPWA](?![A-Za-z0-9_=])", lambda m: parts[m[0]], rng.choice(LATER))
    if rng.random() < 0.3:
        text = rng.choice(["; ", "\n", " && "]).join([rng.choice([p for p in PREAMBLES if p]), text])
    if rng.random() < 0.2:
        text += rng.choice(["; ", "\n", " && ", " | "]) + rng.choice(["ls", "true", "git status", "cat"])
    return text


def zsh_form(rng):
    text = rng.choice(ZSH_COMMANDS)
    for _ in range(rng.choice([1, 1, 1, 2, 2, 3])):
        if rng.random() < 0.15:
            text = wrap(rng, text)
            continue
        parts = {
            "X": text, "Q": sq(text), "D": dq(text),
            "W": rng.choice(["push", "push", "push origin", "status"]), "G": rng.choice(ZSH_GITS),
        }
        text = re.sub(r"(?<![A-Za-z0-9_$-])[XQDWG](?![A-Za-z0-9_=])", lambda m: parts[m[0]], rng.choice(ZSH))
    if rng.random() < 0.3:
        text = rng.choice(["; ", "\n", " && "]).join([rng.choice([p for p in PREAMBLES if p]), text])
    if rng.random() < 0.2:
        text += rng.choice(["; ", "\n", " && ", " | "]) + rng.choice(["ls", "true", "git status", "cat"])
    return text


def wrapper_words(rng):
    words = []
    for _ in range(rng.choice([1, 1, 1, 2, 2, 3])):
        name = rng.choice(WRAPPER_NAMES)
        parts = WRAPPER_PARTS.get(name, WRAPPER_PARTS["env"])
        words += [name] + [rng.choice(parts) for _ in range(rng.choice([0, 1, 1, 2, 2, 3, 4]))]
    return " ".join(words)


def simple(rng, wrappers=False):
    if wrappers and rng.random() < 0.9:
        # A plain push or a harmless command, so that the wrapper decides.
        program = rng.choice(["git push", "git push", "git push origin main", "git status", "git p", "true", "git",
                              "push", "=git push", "$x push", "sh -c 'git push'", ""])
        return " ".join(p for p in (rng.choice(PREFIXES), wrapper_words(rng), program) if p)
    parts = [rng.choice(PREFIXES), rng.choice(WRAPPERS), rng.choice(GIT_WORDS)]
    for _ in range(rng.choice([0, 1, 1, 1, 2, 3])):
        parts.append(rng.choice(GIT_OPTIONS))
    parts.append(rng.choice(SUBCOMMANDS))
    for _ in range(rng.choice([0, 0, 1, 1, 2])):
        parts.append(rng.choice(ARGS))
    if rng.random() < 0.05:
        # A non-git command: data, quoting and safe neighbours.
        parts = [rng.choice(["echo", "printf '%s\\n'", "grep -c", "ls", "cat", "true", "gh repo sync",
                             "gh pr create --body", "git commit -m", "git log --grep"]),
                 rng.choice([sq("git push"), dq("git push $x"), "git push", "push", sq("$(git push)"),
                             "'Document `git push`'", "$(git rev-parse HEAD)"])]
    return " ".join(p for p in parts if p)


def command(rng, wrappers=False):
    inner = simple(rng, wrappers)
    for _ in range(rng.choice([0, 0, 0, 1] if wrappers else [0, 1, 1, 1, 2, 2, 3])):
        inner = wrap(rng, inner)
    pre = [rng.choice(["x=", "x=true", *PREAMBLES[6:]] if wrappers else PREAMBLES) for _ in range(rng.choice([0, 0, 1, 1, 2]))]
    pre = [p for p in pre if p]
    if pre:
        inner = rng.choice(["; ", "\n", " && "]).join(pre + [inner])
    if rng.random() < 0.3:
        # Join a second command, which may itself be a push.
        other = simple(rng) if rng.random() < 0.5 else rng.choice(["ls", "echo ok", "git status", "true"])
        inner = rng.choice([inner + rng.choice(["; ", "\n", " && ", " || ", " | "]) + other,
                            other + rng.choice(["; ", "\n", " && ", " | "]) + inner])
    if rng.random() < 0.15:
        # Stray syntax, for the parse-error gate.
        noise = rng.choice(NOISE)
        at = rng.randrange(len(inner) + 1)
        inner = inner[:at] + noise + inner[at:]
    return inner


def generate(seed, count, wrappers=False, later_forms=False, zsh_forms=False):
    rng = random.Random(seed)
    for _ in range(count):
        yield zsh_form(rng) if zsh_forms else later(rng) if later_forms else command(rng, wrappers)


# ---------------------------------------------------------------------------
# Checking.

_guard = None
_go = None


def load_python_guard():
    spec = importlib.util.spec_from_file_location("push_guard", HOOKS / "push-guard.py")
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    return guard


def build_go_guard(binary):
    subprocess.run(
        ["go", "build", "-trimpath", "-tags", "pushguard_goonly", "-o", str(binary), "."],
        cwd=GO_DIR,
        env={**os.environ, "CGO_ENABLED": "0", "GOFLAGS": "-mod=vendor", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
        check=True,
    )


def init_worker(binary, dialect, workdir, home):
    global _guard, _go
    sys.dont_write_bytecode = True
    _guard = load_python_guard()
    _go = (binary, dialect, workdir, home)


def go_env(home):
    # An empty Git configuration, as in the oracle; the caller's GIT_CONFIG_*
    # (the worker push backstop) must not reach the alias lookup.
    return {"PATH": "/usr/bin", "LC_ALL": "C", "HOME": home, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull}


def go_rule(command):
    binary, dialect, workdir, home = _go
    payload = {"tool_name": "Bash", "cwd": workdir, "tool_input": {"command": command}}
    run = subprocess.run(
        [binary, "deny", "--go-only", "--dialect", dialect],
        input=json.dumps(payload).encode(),
        capture_output=True,
        env=go_env(home),
        timeout=10,
    )
    if run.returncode != 0 or run.stderr:
        return "go-failed"
    if not run.stdout:
        return None
    decision = json.loads(run.stdout)["hookSpecificOutput"]
    if decision["permissionDecision"] != "deny":
        return "go-failed"
    match = GO_RULE.match(decision["permissionDecisionReason"])
    return match[1] if match else "push"


def python_denies(command):
    try:
        return bool(_guard.is_push(command))
    except Exception:
        return True


def all_shells_reject(command):
    for shell in SYNTAX_CHECKS:
        try:
            check = subprocess.run(shell, input=command.encode(), capture_output=True,
                                   env={"PATH": "/usr/bin", "LC_ALL": "C", "HOME": _go[3]}, timeout=10)
        except subprocess.TimeoutExpired:
            return False
        # zsh -n exits 1 for a command starting with ! (the negated status of
        # the command it did not run); only a syntax error is a rejection.
        messages = check.stderr.decode(errors="replace").splitlines()
        if check.returncode == 0 or all(not m.strip() or NOT_SYNTAX.match(m) for m in messages):
            return False
    return True


def check(command):
    py = python_denies(command)
    rule = go_rule(command)
    syntax = rule is None and all_shells_reject(command)
    return py, rule, syntax


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--count", type=int, default=100_000)
    parser.add_argument("--dialect", choices=("zsh", "bash", "both"), default="zsh")
    parser.add_argument("--jobs", type=int, default=os.cpu_count() or 4)
    parser.add_argument("--print", type=int, metavar="N", help="print N commands and exit")
    parser.add_argument("--wrappers", action="store_true",
                        help="generate mostly env and other wrappers with odd options (the default stream is unchanged)")
    parser.add_argument("--later", action="store_true",
                        help="generate code that runs later or elsewhere; the oracle runs all that Go allows")
    parser.add_argument("--zsh", action="store_true",
                        help="generate zsh forms; the oracle runs all that Go allows")
    parser.add_argument("--no-oracle", action="store_true", help="skip the bwrap oracle (the gate is then incomplete)")
    parser.add_argument("report", nargs="?", type=Path)
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    if args.print:
        for c in generate(args.seed, args.print, args.wrappers, args.later, args.zsh):
            print(json.dumps(c))
        return
    if args.report is None:
        parser.error("give a REPORT path")
    try:
        destination = report_dir(args.report)
    except ValueError as error:
        parser.error(str(error))
    with destination:
        failed = run_gate(args, destination)
    if failed:
        sys.exit(1)


def run_gate(args, destination):
    """Run the gate and publish its report; True if the gate failed."""
    commands = list(dict.fromkeys(generate(args.seed, args.count, args.wrappers, args.later, args.zsh)))
    counts = Counter(generated=args.count, unique=len(commands))
    candidates, syntax_failures, go_failures = [], [], []
    with tempfile.TemporaryDirectory(prefix="push-guard-fuzz-") as scratch:
        binary = str(Path(scratch) / "push-guard")
        build_go_guard(binary)
        workdir, home = Path(scratch) / "work", Path(scratch) / "home"
        workdir.mkdir()
        home.mkdir()
        with multiprocessing.get_context("fork").Pool(
            args.jobs, initializer=init_worker, initargs=(binary, args.dialect, str(workdir), str(home))
        ) as pool:
            for command, (py, rule, syntax) in zip(commands, pool.imap(check, commands, chunksize=64)):
                counts["python_denies" if py else "python_allows"] += 1
                counts["go_allows" if rule is None else "go_denies"] += 1
                if rule == "go-failed":
                    go_failures.append(command)
                if (py or args.later or args.zsh) and rule is None:
                    candidates.append(command)
                if syntax:
                    syntax_failures.append(command)
        hits, unchecked = [], []
        oracle_runs = oracle_timeouts = 0
        if not args.no_oracle and candidates:
            spec = importlib.util.spec_from_file_location("push_guard_oracle", HERE / "push_guard_oracle.py")
            oracle_mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(oracle_mod)
            with oracle_mod.Oracle() as oracle, ThreadPoolExecutor(args.jobs) as threads:
                for command, (found, missed) in zip(candidates, threads.map(oracle.run, candidates)):
                    if found:
                        hits.append({"command": command, "variants": sorted(found)})
                    elif missed:
                        # It did not run to its end: the command was not checked.
                        unchecked.append({"command": command, "variants": missed})
                oracle_runs, oracle_timeouts = oracle.runs, oracle.timeouts
    summary = {
        "seed": args.seed,
        "dialect": args.dialect,
        **({"wrappers": True} if args.wrappers else {}),
        **counts,
        **({"later": True} if args.later else {}),
        **({"zsh": True} if args.zsh else {}),
        ("go_allows_checked" if args.later or args.zsh else "python_denies_go_allows"): len(candidates),
        "oracle_checked": 0 if args.no_oracle else len(candidates),
        "oracle_hits": len(hits),
        "oracle_unchecked": len(unchecked),
        "oracle_sandbox_runs": oracle_runs,
        "oracle_timeouts": oracle_timeouts,
        "syntax_failures": len(syntax_failures),
        "go_failures": len(go_failures),
    }
    destination.publish(json.dumps({
        "summary": summary, "hits": hits, "oracle_unchecked": unchecked, "syntax_failures": syntax_failures,
        "go_failures": go_failures, "candidates": candidates,
    }, indent=2) + "\n")
    print(json.dumps(summary, sort_keys=True))
    return bool(hits or unchecked or syntax_failures or go_failures)


if __name__ == "__main__":
    main()
