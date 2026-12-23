package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"mvdan.cc/sh/v3/syntax"
)

func check(t *testing.T, cmd, dialectName string) *finding {
	t.Helper()
	readings, err := readingsFor(dialectName)
	if err != nil {
		t.Fatal(err)
	}
	recordDifferentialCommand(t, cmd, os.Getenv("PUSH_GUARD_DIFF_EMPTY_CWD"))
	_, f := decideCommands([]any{cmd}, t.TempDir(), readings, true)
	return f
}

func expectRule(t *testing.T, cmd, dialectName, rule string) {
	t.Helper()
	f := check(t, cmd, dialectName)
	if rule == "" {
		if f != nil {
			t.Errorf("%q (%s): want allow, got %s", cmd, dialectName, f)
		}
		return
	}
	if f == nil || f.Rule != rule {
		t.Errorf("%q (%s): want rule %s, got %v", cmd, dialectName, rule, f)
	}
}

var allDialects = []string{"zsh", "bash", "both"}

func expectDeny(t *testing.T, cmd string) {
	t.Helper()
	for _, d := range allDialects {
		if f := check(t, cmd, d); f == nil {
			t.Errorf("%q (%s): want deny, got allow", cmd, d)
		}
	}
}

func TestPushSpellings(t *testing.T) {
	for _, c := range []string{
		"git push",
		"/usr/bin/git push origin main",
		"git -C /tmp/repo push origin feature",
		`git -C "my repo" push`,
		"git -c k=v push",
		"git --git-dir=/tmp/r/.git push",
		"git --git-dir /tmp/r/.git push",
		"git --no-pager -C /tmp/repo push",
		"printf ok && git push origin main",
		"printf ok | git push",
		"bash -c 'git push origin main'",
		`bash -lc "cd d && git -C e push"`,
		"FOO=1 git push",
		"sudo git push",
		"sudo -u bob git push",
		"env -i FOO=1 git push",
		"env -S 'git push'",
		"git-push origin",
		"command git push",
		"nohup nice -n 5 git push",
		"timeout 5 git push",
		"git -c alias.p=push p",
		"git -c 'alias.p=!git push' p",
		"git --exec-path /x push",
		"eval git push origin main",
		`eval "git push"`,
		"bash <<< 'git push'",
		"bash <<'EOF'\ngit push\nEOF",
		// Everywhere in the tree, whether or not it would run.
		"if false; then git push; fi",
		"while false; do git push; done",
		"until true; do git push; done",
		"for x in a b; do git push; done",
		"for ((i=0; i<1; i++)); do git push; done",
		"case x in y) git push;; esac",
		`echo "$(case x in x) git push;; esac)" # don't`,
		"(git push)",
		"{ git push; }",
		"f() { git push; }",
		"x=$(git push)",
		"echo `git push`",
		"cat <(git push)",
		"echo ${x:-$(git push)}",
		"echo $(( $(git push) ))",
		"[[ $(git push) ]]",
		"cat <<E\n$(git push)\nE",
		"echo x > $(git push)",
		"a=( $(git push) )",
		"! git push",
		"git push & wait",
		"time git push",
	} {
		for _, d := range allDialects {
			expectRule(t, c, d, "push")
		}
	}
}

func TestZshForms(t *testing.T) {
	for _, c := range []string{"repeat 1 git push", "{git push}", "for x in a; git push", "() { git push }", "{ git push } always { true }", "=git push", "noglob git push", "nocorrect git push", "- git push"} {
		expectRule(t, c, "zsh", "push")
	}
}

func TestSafeCommands(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, "gitconfig"))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_COUNT", "0")
	t.Setenv("GIT_CONFIG_PARAMETERS", "")
	fake := filepath.Join(home, "git")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	original := aliasGitPath
	aliasGitPath = fake
	t.Cleanup(func() { aliasGitPath = original })
	for _, c := range []string{
		"grep -c 'git push' notes.txt",
		`git commit -m "a; git push later"`,
		"git log --grep=push",
		"git -c user.name=x commit -m wip",
		"git status",
		"git -C /tmp/repo status",
		"git stash push -m wip",
		"git pushd",
		"echo git push",
		"cat <<EOF\ngit push\nEOF",
		"git commit -F - <<'EOF'\nit's \"unbalanced\ngit push now\n$(git push)\nEOF",
		`git -C "$dir" status`,
		"git -C ~/repo status",
		`git --git-dir="$d/.git" log $ref`,
		"command -v git push",
		"sudo -l",
		"bash script.sh push",
		"echo ======",
	} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

// The four commands today's Python guard cannot tokenize (ValueError) parse and
// are allowed by the Go reading.
func TestValueErrorCasesAllowed(t *testing.T) {
	for _, c := range []string{"# it's fine\nls", `python3 -c "print(1)" # what's`, "echo a # don't", `echo $'a\'b'`} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
	expectRule(t, "git push # don't", "zsh", "push")
	expectRule(t, `echo $'it\'s'; git push`, "zsh", "push")
}

// Phase 0 parser gaps: mvdan's tree hides a push that bash and zsh run.
func TestDollarContinuation(t *testing.T) {
	d3 := "set -- . push; git -C \"$\\\n@\""
	b2 := "cat <<E\n$\\\n(git push)\nE"
	unquoted := "echo $\\\n(git push)"
	for _, c := range []string{d3, b2} {
		for _, d := range allDialects {
			expectRule(t, c, d, "dollar-continuation")
		}
	}
	expectRule(t, unquoted, "zsh", "dollar-continuation")
	// In single quotes and quoted heredocs it is plain text.
	expectRule(t, "echo '$\\\n(git push)'", "zsh", "")
	expectRule(t, "cat <<'E'\n$\\\n(git push)\nE", "zsh", "")
	// A backslash-newline elsewhere is fine.
	expectRule(t, "git status \\\n  --short", "zsh", "")
}

func TestHeredocContinuation(t *testing.T) {
	f2 := "cat <<true\nFAKE\ntr\\\nue\ngit push\ntrue"
	simple := "cat <<E\nE\\\n\ngit push\nE"
	for _, c := range []string{f2, simple} {
		for _, d := range allDialects {
			expectRule(t, c, d, "heredoc-continuation")
		}
	}
	// Without the rule the walk alone misses them: the push is inside the body.
	for _, c := range []string{f2, simple} {
		file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(c), "")
		if err != nil {
			t.Fatal(err)
		}
		if f := (&walker{dialect: bash, strict: true}).stmts(file.Stmts); f != nil {
			t.Errorf("%q: expected the bare walk to miss the push (parser gap fixed upstream?), got %s", c, f)
		}
	}
	// Quoted heredocs have no continuations; ordinary continued lines are fine.
	expectRule(t, "cat <<'true'\nFAKE\ntr\\\nue\ngit push\ntrue", "zsh", "")
	expectRule(t, "cat <<E\nsome \\\ntext\nE", "zsh", "")
	// R1: <<- with a continued delimiter line; the push after it is a call.
	expectRule(t, "cat <<-true\n\\\n\ttrue\ngit push\ntrue", "bash", "push")
}

func TestANSICDecode(t *testing.T) {
	// F3: $'...' is decoded and truncated at NUL, so the word is "git".
	for _, d := range allDialects {
		expectRule(t, `g$'it\0\'x' push`, d, "push")
		expectRule(t, `git $'pu\x73h'`, d, "push")
		expectRule(t, `git $'push'`, d, "push")
	}
	cases := map[string]string{
		`it\0\'x`: "it", `a\'b`: "a'b", `pu\x73h`: "push", `é`: "é", `\101\x42`: "AB",
		`a\nb`: "a\nb", `x\c@y`: "x", `\q`: `\q`, `\x`: `\x`,
		`\c?`: "\x7f", `\ca\cZ`: "\x01\x1a",
	}
	for in, want := range cases {
		if got := decodeANSIC(in); got != want {
			t.Errorf("decodeANSIC(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestGitWordShapes(t *testing.T) {
	for _, c := range []string{"git $x", `git "$x"`, `git "$@"`, "git [pP]ush", "git pus?", "git $(echo push)"} {
		expectRule(t, c, "zsh", "git-unknown-subcommand")
	}
	expectRule(t, "git {push,x}", "zsh", "push")
	expectRule(t, "git --git-dir=$x status", "zsh", "git-unknown-subcommand")
	for _, c := range []string{"git -C $x log", `git -C "$@" status`, "git -C * status", "git -C {a,b} status"} {
		expectRule(t, c, "zsh", "git-option-fields")
	}
	expectRule(t, "git @(push)", "bash", "git-unknown-subcommand")
	expectRule(t, `git -c "alias.p=$y" p`, "zsh", "git-alias-unknown")
}

func TestGlobCommandFields(t *testing.T) {
	expectRule(t, "[[:alpha:]]it-push", "zsh", "push")
	expectRule(t, "./*.sh", "zsh", "")
}

func TestShellAliasesShareTheAliasDepthLimit(t *testing.T) {
	cmd := "git -c 'alias.a=!git b' -c 'alias.b=!git c' -c 'alias.c=!git d' " +
		"-c 'alias.d=!git e' -c 'alias.e=!git f' -c 'alias.f=!git status' a"
	expectRule(t, cmd, "both", "git-alias-depth")
}

func TestShellAliasAppendsArguments(t *testing.T) {
	for _, cmd := range []string{
		`git -c 'alias.p=!git' p push`,
		`git -c 'alias.p=!true; git' p -C 'my repo' push`,
		`git -c 'alias.p=!shift; git' p status push`,
		`git -c 'alias.p=!git' p "$subcommand"`,
	} {
		if f := check(t, cmd, "both"); f == nil {
			t.Errorf("%q: want deny", cmd)
		}
	}
	for _, cmd := range []string{
		`git -c 'alias.p=!git' p status`,
		`git -c 'alias.p=!git status' p 'x; git push'`,
		`git -c 'alias.p=!git status # comment' p 'git push'`,
	} {
		expectRule(t, cmd, "both", "")
	}
}

func TestArrayExpansionInCommandPosition(t *testing.T) {
	for _, cmd := range []string{
		`x=(git push); "${x[@]}"`,
		`x=(git push); command "${x[@]}"`,
		`x=(git); "${x[0]}" push`,
	} {
		if f := check(t, cmd, "both"); f == nil {
			t.Errorf("%q: want deny", cmd)
		}
	}
	expectRule(t, `x=(git push); printf '%s' "${x[@]}"`, "both", "")
}

func TestImplicitArrayAndPositionalCommands(t *testing.T) {
	for _, cmd := range []string{
		`x=(git); $x push`,
		`x=(git push); $x`,
		`x[0]=git; "$x" push`,
		`set -- git push; "$@"`,
		`set -- git push; $*`,
		`set -- git; "$1" push`,
		`run() { "$@"; }; run git push`,
	} {
		if f := check(t, cmd, "both"); f == nil {
			t.Errorf("%q: want deny", cmd)
		}
	}
	expectRule(t, `set -- git push; printf '%s' "$@"`, "both", "")
}

func TestLiteralFunctionAndArrayArguments(t *testing.T) {
	for _, cmd := range []string{
		`run() { "$@"; }; run make test`,
		`run() { "$@"; }; run git status; run make test`,
		`run() { "$1" "$2"; }; run git status`,
		`run() { "$@"; }; run printf '%s' 'git push'`,
		`x=(ls -la); "${x[@]}"`,
		`x=(git status); "${x[@]}"`,
		`x=(printf '%s' 'git push'); "${x[@]}"`,
		`x=(ls -la); $x --version`,
	} {
		expectRule(t, cmd, "both", "")
	}
	for _, cmd := range []string{
		`run() { "$@"; }; run git status; run git push`,
		`run() { "$1" "$2"; }; run git push`,
		`run() { "$@"; }; run "$@"`,
		`run() { shift; "$@"; }; run make git push`,
		`run() { "$@"; }; run make test; "$runner" git push`,
		`x=(git push); "${x[@]}"`,
		`x=(ls -la); x[0]=git; "${x[@]}"`,
		`if false; then x=(ls -la); fi; "${x[@]}"`,
	} {
		if f := check(t, cmd, "both"); f == nil {
			t.Errorf("%q: want deny", cmd)
		}
	}
}

func TestWrapperInputSuppliesArguments(t *testing.T) {
	for _, cmd := range []string{
		"parallel git ::: push",
		"parallel --env X git ::: status push",
		"parallel git ::: -C ::: . ::: push",
		"echo push | parallel git",
		"echo push | xargs git",
		`printf "%s\n" push | xargs git`,
		"echo --no-pager push | xargs git",
		"echo status push | xargs -n1 git",
		"echo push | xargs --replace git '{}'",
		"echo push | command xargs git",
		"echo push | cat | xargs git",
		`echo "$job" | parallel git`,
		`echo "$job" | xargs git`,
		"echo status | xargs -a jobs git",
		"parallel git :::: jobs",
	} {
		if f := check(t, cmd, "both"); f == nil {
			t.Errorf("%q: want deny", cmd)
		}
	}
	for _, cmd := range []string{
		"parallel git ::: status log",
		"echo status | parallel git",
		"echo status | xargs git",
		`printf "status\n" | xargs git`,
		`echo "$job" | xargs git status`,
		`echo "$job" | parallel git status`,
		"echo push | xargs printf %s",
	} {
		expectRule(t, cmd, "both", "")
	}
}

func TestExpandedGitExecutableLiteralParts(t *testing.T) {
	for _, cmd := range []string{
		`${G:-git} push`,
		`"${G:=git}" push`,
		`"${G:+/usr/bin/git}" push`,
		`"$A/git$B" push`,
		`"$A"/git"$B" push`,
		`"prefix$A/git$B" push`,
		`"${A}g${B}t${C}" push`,
		`"$A/bin/git-push$B"`,
		`"$A/bin/git-send-pack"`,
		`"$A/bin/git-http-push"`,
		`"$A/bin/git-lfs" push`,
		`"$A/bin/git-subtree" push`,
		`"$A/bin/git-svn" dcommit`,
		`"$A/bin/gh" repo sync`,
	} {
		expectRule(t, cmd, "both", "push")
	}
	for _, cmd := range []string{
		`$DOCKER push img`,
		`"$HOME/bin/tool" push`,
		`"$A/docker$B" push`,
		`${G:-docker} push`,
		`"$dir/$cmd" --version`,
		`"$VENV/bin/$tool" x`,
		`"/usr/bin/$tool" --version`,
		`"$VENV/bin/$tool" push`,
	} {
		expectRule(t, cmd, "both", "")
	}
}

func TestEvalOfUnknownCodeDenies(t *testing.T) {
	for _, cmd := range []string{
		`git -c alias.p="!eval git" p push`,
		`eval "$command"`,
		`eval true "$suffix"`,
	} {
		expectRule(t, cmd, "both", "eval-unknown")
	}
	expectRule(t, `eval 'git status'`, "both", "")
	expectRule(t, `git -c 'alias.p=!eval git status' p`, "both", "")
}

func TestShellInitEval(t *testing.T) {
	for _, cmd := range []string{
		`eval "$(ssh-agent -s)"`,
		`eval "$(direnv hook zsh)"`,
		`eval "$(mise activate bash)"`,
		`eval "$(pyenv init - zsh)"`,
		`eval "$(rbenv init -)"`,
		`eval "$(starship init bash)"`,
	} {
		expectRule(t, cmd, "both", "")
	}
	for _, cmd := range []string{
		`eval "$(unknown -s)"`,
		`eval "$(ssh-agent "$option")"`,
		`eval "$(ssh-agent -s)" "$suffix"`,
		`eval "$(other; ssh-agent -s)"`,
		`eval "$(ssh-agent -s <input)"`,
		`ssh-agent() { printf '%s' 'shell code'; }; eval "$(ssh-agent -s)"`,
		`PATH=./bin eval "$(ssh-agent -s)"`,
	} {
		expectRule(t, cmd, "both", "eval-unknown")
	}
	expectRule(t, `eval "$(ssh-agent -s; git push)"`, "both", "push")
}

func TestGitExtensionPublishingActions(t *testing.T) {
	for _, cmd := range []string{
		"git flow feature publish f",
		"git flow bugfix publish b",
		"git flow release publish v",
		"git flow hotfix publish h",
		"git flow publish",
		"git flow release finish -p",
		"git flow hotfix finish -kp h",
		"git flow feature finish --push f",
		"git flow bugfix finish --push b",
		"git flow release finish --pushtag v",
		"git flow finish --push",
		"git flow finish -p",
		"git-flow release finish -p",
		`"$prefix/git-flow" feature publish f`,
		`git -c 'alias.deliver=flow release finish -p' deliver`,
		`git flow release finish "$options"`,
		"git svn set-tree HEAD",
		"git svn branch release",
		"git-svn --username name branch release",
	} {
		expectRule(t, cmd, "both", "push")
	}
	for _, cmd := range []string{
		"git flow feature",
		"git flow feature start f",
		"git flow feature finish -p f",
		"git flow release finish --no-push v",
		"git flow release finish -m '-p' v",
		"git flow release finish -mp v",
		"git flow release finish -- -p",
		"git svn info",
		"git svn fetch",
	} {
		expectRule(t, cmd, "both", "")
	}
}

func TestDialects(t *testing.T) {
	zshOnly := "for f in ${=P}; do ls $f; done"
	bashOnly := `for k in "${!m[@]}"; do echo $k; done`
	expectRule(t, zshOnly, "zsh", "")
	expectRule(t, zshOnly, "bash", "parse-error")
	expectRule(t, zshOnly, "both", "parse-error")
	expectRule(t, bashOnly, "bash", "")
	expectRule(t, bashOnly, "zsh", "parse-error")
	// The lenient reading still walks: bash sees the extglob subcommand.
	expectRule(t, "git @(push)", "zsh", "git-unknown-subcommand")
	// Malformed in every shell.
	expectRule(t, `echo "a`, "zsh", "parse-error")
	// A named shell's string is parsed strictly in that shell's dialect.
	expectRule(t, `bash -c 'echo "a'`, "zsh", "parse-error")
	if _, err := readingsFor("fish"); err == nil {
		t.Error("unknown dialect accepted")
	}
}

func TestDepthLimit(t *testing.T) {
	c := "true"
	for i := 0; i < maxDepth+2; i++ {
		c = "bash -c '" + strings.ReplaceAll(c, "'", `'\''`) + "'"
	}
	expectRule(t, c, "zsh", "depth")
}

// Types that embed a known node satisfy the interfaces but are not in any
// switch, which is what a new node type from a parser upgrade looks like.
type newCommand struct{ *syntax.CallExpr }
type newWordPart struct{ *syntax.Lit }
type newArithm struct{ *syntax.BinaryArithm }
type newTest struct{ *syntax.UnaryTest }
type newLoop struct{ *syntax.WordIter }

func TestUnknownNodeDenies(t *testing.T) {
	w := &walker{}
	results := []*finding{
		w.command(&newCommand{&syntax.CallExpr{}}),
		w.part(&newWordPart{&syntax.Lit{}}),
		w.arithm(&newArithm{&syntax.BinaryArithm{}}),
		w.test(&newTest{&syntax.UnaryTest{}}),
		w.loop(&newLoop{&syntax.WordIter{}}),
		w.stmt(&syntax.Stmt{Cmd: &newCommand{&syntax.CallExpr{}}}),
	}
	for i, f := range results {
		if f == nil || f.Rule != "unsupported-syntax" {
			t.Errorf("case %d: want unsupported-syntax, got %v", i, f)
		}
	}
}

func TestArgvPayload(t *testing.T) {
	r, _ := readingsFor("both")
	for _, argv := range [][]string{{"git", "push"}, {"git", "-C", "/tmp/r", "push", "origin"}, {"bash", "-lc", "git -C d push origin main"}, {"sh", "-c", "eval 'git push'"}, {"env", "-i", "git", "-c", "k=v", "push"}, {"git push"}} {
		recordDifferentialCommand(t, argv, "")
		if f := (&inspection{}).checkArgv(argv, r); f == nil || f.Rule != "push" {
			t.Errorf("%q: want push, got %v", argv, f)
		}
	}
	for _, argv := range [][]string{{"git", "stash", "push"}, {"bash", "-lc", "git status"}} {
		recordDifferentialCommand(t, argv, "")
		if f := (&inspection{}).checkArgv(argv, r); f != nil {
			t.Errorf("%q: want allow, got %s", argv, f)
		}
	}
}

func TestPayload(t *testing.T) {
	r, _ := readingsFor("zsh")
	cases := map[string]string{
		`{"tool_name":"Bash","tool_input":{"command":"git push"}}`:  "push",
		`{"tool_name":"Bash","tool_input":{"command":"ls"}}`:        "",
		`{"tool_name":"shell","tool_input":{"cmd":["git","push"]}}`: "push",
		`{"tool_name":"apply_patch","tool_input":{"input":"x"}}`:    "",
		`{"tool_name":"Bash","tool_input":{"nothing":1}}`:           "bad-payload",
		`{"tool_name":"Bash","tool_input":{"command":3}}`:           "bad-payload",
		`{"tool_name":"Bash","tool_input":{"command":["git",1]}}`:   "bad-payload",
		`not json`:                  "bad-payload",
		`[]`:                        "bad-payload",
		``:                          "bad-payload",
		`{"tool_input":"git push"}`: "push",
	}
	for in, want := range cases {
		_, f := decideFixture(t, []byte(in), r)
		got := ""
		if f != nil {
			got = f.Rule
		}
		if got != want {
			t.Errorf("%s: want %q, got %q", in, want, got)
		}
	}
}

func TestShadowLog(t *testing.T) {
	p := filepath.Join(testHome(t), ".local", "state", "push-guard", "disagree.jsonl")
	shadowLog("ls", "allow", nil)
	shadowLog("git push", "push", &finding{Rule: "push"})
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("logged an agreement")
	}
	shadowLog("echo a # don't", "error", nil)
	shadowLog("git @(push)", "allow", &finding{Rule: "git-unknown-subcommand", Detail: "x"})
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 2 {
		t.Fatalf("want 2 lines, got %q", data)
	}
	var e map[string]string
	if err := json.Unmarshal([]byte(lines[1]), &e); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"command": "git @(push)", "python": "allow", "go": "deny", "denied_by": "go", "rule": "git-unknown-subcommand"}
	if len(e) != len(want) {
		t.Errorf("unexpected fields: %v", e)
	}
	for k, v := range want {
		if e[k] != v {
			t.Errorf("%s = %q, want %q", k, e[k], v)
		}
	}
	// A Python-only denial names the reading and its verdict.
	if err := json.Unmarshal([]byte(lines[0]), &e); err != nil {
		t.Fatal(err)
	}
	if e["denied_by"] != "python" || e["rule"] != "python-error" {
		t.Errorf("python-only denial logged as %v", e)
	}
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Errorf("log mode %v", st.Mode().Perm())
	}
	// Rotation at 1 MB keeps one previous file.
	if err := os.WriteFile(p, []byte(strings.Repeat("x", shadowMax-10)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	shadowLog("ls", "error", nil)
	if st, err := os.Stat(p + ".1"); err != nil || st.Size() != shadowMax-9 {
		t.Fatalf("no rotation: %v", err)
	}
	if data, _ := os.ReadFile(p); !strings.HasPrefix(string(data), `{"command":"ls"`) {
		t.Errorf("new log after rotation: %q", data)
	}
}

func TestShadowLogCapsRecords(t *testing.T) {
	p := filepath.Join(testHome(t), ".local", "state", "push-guard", "disagree.jsonl")
	shadowLog(strings.Repeat("é", shadowMax), "error", nil)
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) > shadowRecordMax+256 {
		t.Errorf("record of %d bytes, cap %d", len(data), shadowRecordMax)
	}
	var e map[string]any
	if err := json.Unmarshal(data, &e); err != nil {
		t.Fatalf("capped record is not JSON: %v", err)
	}
	if c, _ := e["command"].(string); !strings.HasPrefix(c, "éé") || strings.ContainsRune(c, '\uFFFD') {
		t.Errorf("command cut badly: %q...", truncate(c, 20))
	}
	if e["truncated"] != true {
		t.Errorf("truncated not marked: %v", e["truncated"])
	}
}

// The log never follows a symlink, never blocks on a FIFO and writes only to a
// regular file in a real directory.
func TestShadowLogRefusesNonRegularTargets(t *testing.T) {
	// dir is $HOME/.local/state for each case.
	stateDir := func() string {
		dir := filepath.Join(testHome(t), ".local", "state")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	disagree := func(string) {
		done := make(chan struct{})
		go func() { shadowLog("git @(push)", "allow", &finding{Rule: "x"}); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("shadowLog blocked")
		}
	}

	// A symlink at the log path.
	dir := stateDir()
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(dir, "push-guard"), 0o700)
	if err := os.Symlink(outside, filepath.Join(dir, "push-guard", "disagree.jsonl")); err != nil {
		t.Fatal(err)
	}
	disagree(dir)
	if data, _ := os.ReadFile(outside); len(data) != 0 {
		t.Errorf("followed a symlinked log: %q", data)
	}

	// A symlinked state directory.
	dir = stateDir()
	target := t.TempDir()
	if err := os.Symlink(target, filepath.Join(dir, "push-guard")); err != nil {
		t.Fatal(err)
	}
	disagree(dir)
	if entries, _ := os.ReadDir(target); len(entries) != 0 {
		t.Errorf("followed a symlinked log directory: %v", entries)
	}

	// A FIFO at the log path, with and without a reader.
	dir = stateDir()
	os.MkdirAll(filepath.Join(dir, "push-guard"), 0o700)
	fifo := filepath.Join(dir, "push-guard", "disagree.jsonl")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	disagree(dir)
	r, err := os.OpenFile(fifo, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	disagree(dir)
	buf := make([]byte, 64)
	if n, _ := r.Read(buf); n != 0 {
		t.Errorf("wrote to a FIFO: %q", buf[:n])
	}
}

// Every directory between $HOME and the log is opened without following
// symlinks (Q5): a symlinked ~/.local/state or ~/.local is refused, and nothing
// lands where it points. XDG_STATE_HOME is ignored (R5): naming the symlinked
// ~/.local/state there must not make it trusted.
func TestShadowLogRefusesSymlinkedAncestors(t *testing.T) {
	for _, link := range []string{".local", ".local/state"} {
		for _, xdg := range []string{"", "home", "target"} {
			home := testHome(t)
			target := t.TempDir()
			os.MkdirAll(filepath.Join(home, filepath.Dir(link)), 0o700)
			if err := os.Symlink(target, filepath.Join(home, link)); err != nil {
				t.Fatal(err)
			}
			switch xdg {
			case "home":
				t.Setenv("XDG_STATE_HOME", filepath.Join(home, ".local", "state"))
			case "target":
				t.Setenv("XDG_STATE_HOME", target)
			}
			shadowLog("git @(push)", "allow", &finding{Rule: "x"})
			filepath.WalkDir(target, func(p string, d os.DirEntry, err error) error {
				if p != target {
					t.Errorf("%s symlinked, XDG_STATE_HOME %q: wrote %s", link, xdg, p)
				}
				return nil
			})
		}
	}

	// The default location works with real directories, created 0700, whatever
	// XDG_STATE_HOME says.
	home := testHome(t)
	other := t.TempDir()
	t.Setenv("XDG_STATE_HOME", other)
	shadowLog("git @(push)", "allow", &finding{Rule: "x"})
	if _, err := os.Stat(filepath.Join(home, ".local", "state", "push-guard", "disagree.jsonl")); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(filepath.Join(home, ".local", "state", "push-guard")); st.Mode().Perm() != 0o700 {
		t.Errorf("state dir mode %v", st.Mode().Perm())
	}
	if entries, _ := os.ReadDir(other); len(entries) != 0 {
		t.Errorf("used XDG_STATE_HOME: %v", entries)
	}

	// A missing or relative $HOME logs nothing.
	for _, h := range []string{filepath.Join(t.TempDir(), "gone"), "rel"} {
		t.Setenv("HOME", h)
		shadowLog("git @(push)", "allow", &finding{Rule: "x"})
		if _, err := os.Stat(h); !os.IsNotExist(err) {
			os.RemoveAll("rel")
			t.Errorf("HOME %q was created", h)
		}
	}
}

// testHome points $HOME at a new temp dir, with XDG_STATE_HOME unset.
func testHome(t *testing.T) string {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_STATE_HOME", "")
	return home
}

func TestParseArgs(t *testing.T) {
	const h = "--helper=/hooks/push-guard.py "
	ok := map[string]options{
		h:                        {helper: "/hooks/push-guard.py", mode: "ask", dialect: "both"},
		h + "ask":                {helper: "/hooks/push-guard.py", mode: "ask", dialect: "both"},
		h + "deny --dialect zsh": {helper: "/hooks/push-guard.py", mode: "deny", dialect: "zsh"},
		h + "ask --dialect=bash": {helper: "/hooks/push-guard.py", mode: "ask", dialect: "bash"},
	}
	for in, want := range ok {
		if got := parseArgs(strings.Fields(in)); got != want {
			t.Errorf("%q: got %+v, want %+v", in, got, want)
		}
	}
	// The mode comes only from the first hook argument; anything unknown denies
	// (Q7). --go-only exists only in the test build (-tags pushguard_goonly, R4).
	// The helper comes only from push-guard.sh's leading --helper= (R6).
	for _, args := range [][]string{{""}, {"maybe"}, {"--dialect", "zsh"}, {"deny", "--dialect", "zsh", "ask"},
		{"ask", "--bogus"}, {"ask", "--dialect"}, {"deny", "--go-only"}, {"deny", "--dialect", "zsh", "--go-only"},
		{"ask", "--dialect", "fish"}, {"ask", "--dialect=", "zsh"}, {"--helper="}, {"ask", "--helper=/x"}} {
		for _, args := range [][]string{args, append([]string{"--helper=/h"}, args...)} {
			if got := parseArgs(args); got.bad == "" || got.mode != "deny" {
				t.Errorf("%q: got %+v, want a denial", args, got)
			}
		}
	}
	// Without --helper even valid hook arguments deny.
	for _, args := range [][]string{{}, {"ask"}, {"deny", "--dialect", "zsh"}} {
		if got := parseArgs(args); got.bad == "" || got.mode != "deny" {
			t.Errorf("%q: got %+v, want a denial", args, got)
		}
	}
}

func TestPayloadBytes(t *testing.T) {
	for _, raw := range []string{
		"{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"l\x00s\"}}",
		"{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"ls\"}}\x00",
		"{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"l\xffs\"}}",
	} {
		if _, f := decideFixture(t, []byte(raw), mustReadings(t, "zsh")); f == nil || f.Rule != "bad-payload" {
			t.Errorf("%q: got %+v, want bad-payload", raw, f)
		}
	}
}

func mustReadings(t *testing.T, dialect string) []reading {
	r, err := readingsFor(dialect)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestParsePythonOutput(t *testing.T) {
	line := `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "push guard: x é"}}`
	if v, out, ok := parsePythonOutput(nil, "deny"); !ok || v != "allow" || out != "" {
		t.Errorf("empty: %v %q %v", v, out, ok)
	}
	v, out, ok := parsePythonOutput([]byte(line+"\n"), "deny")
	if !ok || v != "push" || out != hookJSON("deny", "push guard: x é") {
		t.Errorf("decision: %v %q %v", v, out, ok)
	}
	if v, _, _ := parsePythonOutput([]byte(strings.Replace(line, "x", "could not check", 1)+"\n"), "deny"); v != "error" {
		t.Errorf("python's own failure is %q", v)
	}
	for name, bad := range map[string]string{
		"no newline":     line,
		"blank line":     line + "\n\n",
		"two lines":      line + "\n" + line + "\n",
		"allow word":     "allow\n",
		"only newline":   "\n",
		"NUL in line":    strings.Replace(line, "x", "x\x00", 1) + "\n",
		"NUL around":     "al\x00low\n",
		"bad UTF-8":      strings.Replace(line, "x", "x\xff", 1) + "\n",
		"weaker":         strings.Replace(line, `"deny"`, `"ask"`, 1) + "\n",
		"extra field":    strings.Replace(line, `}}`, `, "x": 1}}`, 1) + "\n",
		"extra top":      strings.Replace(line, `}}`, `}, "x": 1}`, 1) + "\n",
		"empty object":   `{"hookSpecificOutput": {}}` + "\n",
		"other event":    strings.Replace(line, "PreToolUse", "PostToolUse", 1) + "\n",
		"number reason":  strings.Replace(line, `"push guard: x é"`, `1`, 1) + "\n",
		"trailing space": line + " \n",
		"raw control":    strings.Replace(line, "x", "x\x01", 1) + "\n",
	} {
		if _, _, ok := parsePythonOutput([]byte(bad), "deny"); ok {
			t.Errorf("%s: accepted %q", name, bad)
		}
	}
}

// taskset -p (pid mode) changes an existing process's affinity and runs no
// command, so its operands (mask and pid) are not a wrapped command.
func TestTasksetPidMode(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"taskset -p $$",
			"taskset -pc $$",
			"taskset -cp 0-3 $$",
			"taskset -p 0x3 $pid",
			"taskset --pid $$",
			"taskset --pid --cpu-list 0 $$",
			"taskset -a -p 3 $$",
			"fc-list | head -1; taskset -pc $$",
		} {
			expectRule(t, c, d, "")
		}
		for _, c := range []string{
			"taskset -c 1 git push",
			"taskset 0x3 git push",
			"taskset -- 1 git push",
			"taskset -c 1 git -C d push",
		} {
			expectRule(t, c, d, "push")
		}
		// A command after an unknown operand is still unknown.
		expectRule(t, "taskset -c $mask git push", d, "wrapper-option-fields")
	}
}

// applyPatchPayload is a Codex PreToolUse payload for its file-edit tool: Codex
// runs the hook for every tool when no matcher is set, with tool_name
// "apply_patch" and the patch text in tool_input.command. The patch edits a
// script that mentions a push and has an unbalanced quote.
func applyPatchPayload(name string) []byte {
	patch := "*** Begin Patch\n*** Update File: scripts/release.sh\n@@ release() {\n   git tag \"v$1\"\n   git push origin main\n-  echo done\n+  echo \"released v$1, don't forget\n }\n*** End Patch\n"
	b, _ := json.Marshal(map[string]any{
		"session_id": "s", "turn_id": "t", "transcript_path": nil, "cwd": "/tmp",
		"hook_event_name": "PreToolUse", "model": "gpt-5.5", "permission_mode": "bypassPermissions",
		"tool_name": name, "tool_use_id": "call_1", "tool_input": map[string]any{"command": patch},
	})
	return b
}

func TestApplyPatchPayloadIsNotAShellCommand(t *testing.T) {
	r, _ := readingsFor("zsh")
	if _, f := decideFixture(t, applyPatchPayload("apply_patch"), r); f != nil {
		t.Errorf("apply_patch: want allow, got %s", f)
	}
	// Only the exact name: anything else is read as today.
	for _, name := range []string{"Apply_patch", "apply_patch ", " apply_patch", "apply_patchx", "functions.apply_patch", "Bash", "exec_command"} {
		if _, f := decideFixture(t, applyPatchPayload(name), r); f == nil {
			t.Errorf("%q: want deny, got allow", name)
		}
	}
	// A tool_name that is not a string stays as today.
	raw := strings.Replace(string(applyPatchPayload("apply_patch")), `"tool_name":"apply_patch"`, `"tool_name":["apply_patch"]`, 1)
	if _, f := decideFixture(t, []byte(raw), r); f == nil {
		t.Errorf("array tool_name: want deny, got allow")
	}
}

// Phase 4 gate: forms zsh rejects that mvdan's zsh parser reads as plain
// words deny as parse errors in the zsh reading.
func TestZshRejectedForms(t *testing.T) {
	for _, c := range []string{
		"A=1 repeat 1 git push",
		"A=1 ! ls",
		"A=1 time ls",
		"A=1 coproc ls",
		"A=1 [[ x ]]",
		"ls; FOO=a:b repeat 1 ls",
		"! coproc ls",
		"coproc ! ls",
		"coproc coproc ls",
		"echo $${(x)",
		"echo $${x",
	} {
		expectRule(t, c, "zsh", "parse-error")
		expectRule(t, c, "both", "parse-error")
	}
	for _, c := range []string{
		"A=1 repeat 1 ls", "A=1 time ls", "A=1 ! ls",
	} {
		expectRule(t, c, "bash", "")
	}
	for _, c := range []string{
		"repeat 1 ls", "time ls", "! ls", "coproc ls", "A=1 nocorrect ls", "A=1 exec ls", "A=1 builtin echo x",
		"echo $${x}", "echo \"$${(x)\"", "echo $$x", "echo 'A=1 repeat'", "x=repeat; echo $x",
	} {
		expectRule(t, c, "zsh", "")
	}
}

// Phase 4 fuzz gate: bash ends a backquote substitution at the first
// unescaped backquote, even inside quotes; mvdan reads on, so the trees differ.
func TestBackquoteNesting(t *testing.T) {
	for _, c := range []string{
		"`cat 'a`git push`b'`",
		"`echo 'git`git push`'`",
		"echo `echo \"a`git push`b\"`",
		"x=`echo 'a`b'`",
	} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, c := range []string{"echo `date`", "x=`echo 'a'`", "echo `echo \\`date\\``", "echo '`a`b`c`'", "echo \"`date` `date`\""} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 syntax gate: mvdan's zsh parser reads zsh's coproc as a word, so a
// reserved word after it is read as a word too and the tree is not zsh's.
func TestZshCoprocCompound(t *testing.T) {
	for _, c := range []string{"coproc {", "coproc if", "coproc for", "coproc repeat", "coproc repeat 1 git push", "coproc time git push", "coproc [[ x ]]"} {
		expectRule(t, c, "zsh", "parse-error")
	}
	expectRule(t, "coproc ls", "zsh", "")
	expectRule(t, "coproc nocorrect ls", "zsh", "")
}

// Phase 4 syntax gate: in an unquoted heredoc, a substitution that runs past
// the delimiter line is read by mvdan, while bash and zsh end the body first.
func TestHeredocSubstitutionPastDelimiter(t *testing.T) {
	for _, c := range []string{"cat <<E\n$(cat\nE\nx)", "cat <<E\n`echo\nE\nx`", "cat <<-E\n$(cat\n\tE\npush)"} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, d := range allDialects {
		expectRule(t, "cat <<E\n$(echo\nhi)\nE", d, "")
		expectRule(t, "cat <<'E'\n$(cat\nE\n", d, "")
	}
}

// Phase 4 fuzz gate: --shallow-file takes a value (git.c handle_options).
func TestGitShallowFileOption(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "git --shallow-file f push", d, "push")
		expectRule(t, "git --shallow-file f send-pack", d, "push")
	}
}

// Review round 1, R1: main reads --shallow-file as a flag, so the next
// word is the subcommand. Read both ways and deny if either pushes.
func TestGitShallowFileBothReadings(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "git --shallow-file send-pack status", d, "push")
		expectRule(t, "git --shallow-file push status", d, "push")
		expectRule(t, "git --shallow-file status log", d, "")
	}
}

func TestGitShallowFileExpandedOption(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, `git "--shallow-file$x" status push`, d, "push")
		expectRule(t, `git "--shallow-$x" status send-pack`, d, "push")
		expectRule(t, `git "--shallow-file$x" push status`, d, "push")
		expectRule(t, `git "--shallow-file$x" status log`, d, "")
	}
}

// Phase 4 fuzz gate: eval ends its options at --, as bash and zsh do.
func TestEvalDoubleDash(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "eval -- git push", d, "push")
		expectRule(t, "eval -- 'git push'", d, "push")
		expectRule(t, `eval -- "git http-push"`, d, "push")
		expectRule(t, "eval -- git status", d, "")
	}
}

// Review round 1, R6: eval reads its arguments as given and with one leading
// -- removed, never every suffix (quadratic in the number of --).
func TestEvalDoubleDashOnce(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "eval -- git push", d, "push")
		expectRule(t, "eval -- -- git status", d, "")
		start := time.Now()
		check(t, "eval"+strings.Repeat(" --", 3000)+" git status", d)
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Errorf("eval with 3000 -- (%s) took %s", d, elapsed)
		}
	}
}

// Review round 1, R2: argument lists past the expansion budget with an
// unresolved word left must ask, never fall back to a weaker reading.
func TestExpansionBudgetAsks(t *testing.T) {
	pairs := strings.Repeat(` --rcfile "$opt"`, 7)
	for _, d := range allDialects {
		expectRule(t, "opt=unused; opts=(-c 'git push'); bash"+pairs+` "${opts[@]}"`, d, "word-limit")
		expectRule(t, "opt=unused; opts=(-c 'if'); bash"+pairs+` "${opts[@]}"`, d, "word-limit")
		// Under the budget the array is resolved.
		expectRule(t, "opt=unused; opts=(-c 'git push'); bash"+` "${opts[@]}"`, d, "push")
		// Only a program whose arguments the reading interprets asks.
		expectRule(t, "opt=unused; opts=(-c 'git push'); x"+pairs+` "${opts[@]}"`, d, "")
		expectRule(t, "opt=unused; opts=(-c 'git push'); sudo bash"+pairs+` "${opts[@]}"`, d, "word-limit")
		expectRule(t, "opt=unused; opts=(-c 'git push'); env bash"+pairs+` "${opts[@]}"`, d, "word-limit")
		expectRule(t, "opt=unused; opts=(push); git"+strings.Repeat(` -c "$opt"`, 7)+` "${opts[@]}"`, d, "word-limit")
		expectRule(t, "opt=unused; opts=(-c 'git push'); $x -v"+pairs+` "${opts[@]}"`, d, "word-limit")
		// Under the budget a command that ignores its arguments still allows.
		expectRule(t, "opt=unused; echo"+strings.Repeat(` --rcfile "$opt"`, 6)+" done", d, "")
	}
}

func TestHeredocIntoShellBody(t *testing.T) {
	for _, c := range []string{
		"bash <<'E'\necho $(git push)\nE",
		"bash <<'E'\nx=$(git push)\nE",
		"sh <<-'E'\n\techo *; git push\n\tE",
		"bash <<E\necho \\$(git push)\nE",
		"zsh <<\"E\"\n(git push)\nE",
	} {
		for _, d := range allDialects {
			expectRule(t, c, d, "push")
		}
	}
	for _, c := range []string{
		"bash <<'E'\necho $(date) *\nE",
		"cat <<'E'\necho $(git push)\nE",
	} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

func TestHeredocForPossibleShell(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "\"$PY\" - <<'EOF'\nprint(len([1]))\nEOF", d, "")
		expectRule(t, "$x - <<'EOF'\ndef f(a): return (a)\nEOF", d, "")
		expectRule(t, "\"$SH\" - <<'EOF'\necho $(git push)\nEOF", d, "push")
		expectRule(t, "bash - <<'EOF'\nprint(len([1]))\nEOF", d, "parse-error")
	}
}

func TestLiteralEchoSubstitution(t *testing.T) {
	for _, c := range []string{
		"$(echo git) ?ush",
		"$(echo git) push",
		"`echo git` push",
		"$(printf git) push",
		"$(echo git push)",
		"$(echo) $(echo git) push",
		"git $(echo pu)sh",
		"\"$(echo git)\" push",
	} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, c := range []string{
		"$(echo git) status",
		"$(echo ls) push",
		"\"$(echo git push)\"",
		"echo $(echo git push)",
		"$(printf '%s' git) status",
	} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

func TestPrintfLines(t *testing.T) {
	expectDeny(t, "`printf '%s\\n' git push`")
	expectDeny(t, "$(printf '%s ' git push)")
	expectRule(t, "$(printf '%s\\n' git status)", "zsh", "")
}

func TestAssignmentsAfterLeadingUnknown(t *testing.T) {
	for _, c := range []string{
		"$x FOO=1 git push",
		"$x FOO=a:b git push origin main",
		"$x A=1 B=2 git-push",
		"$(echo) FOO=1 git push",
	} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, c := range []string{"$x FOO=1 git status", "$x FOO=1 ls push", "FOO=1 git status"} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

func TestDefaultedParamConstants(t *testing.T) {
	for _, c := range []string{"x=git; ${x:-} push", "x=git; ${x:-y} push", "x=git; ${x-} push", "x=git; ${x:=y} push", "x=git; ${x:?} push", "x=push; git ${x:-status}"} {
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, c := range []string{"x=git; ${x:-} status", "x=ls; ${x:-y} push", "x=git; ${x:+y} push"} {
		for _, d := range allDialects {
			expectRule(t, c, d, "")
		}
	}
}

func TestConstantsWithIFS(t *testing.T) {
	expectDeny(t, "G=/usr/bin/git && IFS=, $G push")
	expectRule(t, "G=/usr/bin/git && IFS=, $G status", "zsh", "")
}

func TestZshPrecommandAssignments(t *testing.T) {
	for _, c := range []string{
		"coproc git push; () { :; }",
		"coproc A=1 git push",
		"coproc A=1 B=2 git-push",
		"nocorrect A=1 git push",
	} {
		expectRule(t, c, "zsh", "push")
	}
	expectRule(t, "coproc A=1 git status", "zsh", "")
	expectRule(t, "nocorrect A=1 ls push", "zsh", "")
}

func TestEmptyBackquotes(t *testing.T) {
	expectDeny(t, "``stdbuf -oL git --work-tree . \"push\"``")
	expectDeny(t, "$(true)env git push")
	expectRule(t, "$(true)env git status", "zsh", "")
}

func TestPrecommandKeepsUnboundFunctionCheck(t *testing.T) {
	for _, c := range []string{
		`run() { "$@"; }; coproc run true`,
		`run() { "$@"; }; nocorrect A=1 run true`,
		`run() { "$@"; }; coproc A=1 run true`,
		`run() { $1 push; }; coproc run ls`,
	} {
		for _, d := range []string{"zsh", "both"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	expectRule(t, `run() { "$@"; }; coproc run git push`, "zsh", "array-command")
	expectRule(t, `run() { ls; }; coproc run true`, "zsh", "")
}

func TestKnownArgumentCallKeepsUnknownArgumentCheck(t *testing.T) {
	for _, call := range []string{
		`find . -exec run true ';'`,
		`find . -execdir run true ';'`,
		`find . -ok run true ';'`,
		`verb=-exec; find . "${verb:-unused}" run true ';'`,
		`echo x | xargs run true`,
		`env run true`,
		`env A=1 run true`,
		`nice run true`,
		`timeout 5 run true`,
		`command run true`,
		`builtin run true`,
		`exec run true`,
		`noglob run true`,
		`x=true; run "$x"`,
		`x=run; $x true`,
		`run {true,:}`,
	} {
		c := `run() { "$@"; }; ` + call
		for _, d := range allDialects {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, call := range []string{`coproc run true`, `nocorrect run true`, `nocorrect A=1 run true`} {
		c := `run() { "$@"; }; ` + call
		for _, d := range []string{"zsh", "both"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
	}
	for _, d := range allDialects {
		expectRule(t, `run() { ls "$@"; }; find . -exec run true ';'`, d, "")
		expectRule(t, `run() { ls; }; env run true`, d, "")
		expectRule(t, `run() { "$@"; }; run true`, d, "")
		expectRule(t, `run() { "$@"; }; run "make" 'test'`, d, "")
		// time and ! are syntax around the statement's own command.
		expectRule(t, `run() { "$@"; }; time run true`, d, "")
		expectRule(t, `run() { "$@"; }; ! run true`, d, "")
	}
}

func TestNestedFunctionCallsKeepUnknownArgumentCheck(t *testing.T) {
	for _, nesting := range []string{
		`inner() { "$@"; }; outer() { inner true; }; `,
		`inner() { "$@"; }; middle() { inner true; }; outer() { middle true; }; `,
		`outer() { middle true; }; middle() { inner true; }; inner() { "$@"; }; `,
	} {
		for _, call := range []string{
			`find . -exec outer true ';'`,
			`find . -execdir outer true ';'`,
			`find . -ok outer true ';'`,
			`verb=-exec; find . "${verb:-unused}" outer true ';'`,
			`echo x | xargs outer true`,
			`env outer true`,
			`env A=1 outer true`,
			`nice outer true`,
			`timeout 5 outer true`,
			`command outer true`,
			`builtin outer true`,
			`exec outer true`,
			`noglob outer true`,
		} {
			expectDeny(t, nesting+call)
		}
		for _, call := range []string{
			`coproc outer true`,
			`coproc A=1 outer true`,
			`nocorrect outer true`,
			`nocorrect A=1 outer true`,
		} {
			for _, d := range []string{"zsh", "both"} {
				expectRule(t, nesting+call, d, "array-command")
			}
		}
		expectRule(t, nesting+`time outer true`, "both", "")
		expectRule(t, nesting+`! outer true`, "both", "")
	}
}

// Phase 4 fuzz gate: mvdan keeps the text of a glob group as one literal, but
// zsh runs the substitutions in it, and bash those in an extended glob.
func TestGlobGroupSubstitutions(t *testing.T) {
	for _, c := range []string{
		"echo x($(git push))",
		"echo x(`git push`)",
		`echo x("$(git push)")`,
		"echo x(a|$(git 'push'))",
		"echo x(${x:-$(git push)})",
		"echo x(<(git push))",
		"echo x(a>(git push))",
		"echo x(a)(b|$(git push))",
		"echo {a,x($(git push))}",
		"x=y(a|$(git push))",
		"[[ x == (a|$(git push)) ]]",
		"case x in x($(git push))) ls;; esac",
		"for i in x($(git push)); do :; done",
		"ls > x($(git push))",
		`"$(echo x($(git push)))"`,
		"echo x($(echo y($(git push))))",
	} {
		expectRule(t, c, "zsh", "push")
	}
	for _, c := range []string{"echo @($(git push))", "echo x!(a|`git push`)", "[[ x == @(a|$(git push)) ]]"} {
		for _, d := range allDialects {
			expectRule(t, c, d, "push")
		}
	}
	for _, c := range []string{
		"ls *(.)", "ls *(.om[1,3])", "ls x(a|b)", "ls x(<1-5>|<->)", "ls *(e:'reply=x':)", "echo x($(date))",
		"echo x(`date`|<(ls))", `echo "(a <(git push))"`, "echo x($a|${b:-c})", `echo x(\;)`, "[[ $x == (a|b) ]]",
	} {
		expectRule(t, c, "zsh", "")
	}
	for _, c := range []string{"echo @(a|b)", "echo !(x$(date))", "[[ $x == @(a|b) ]]"} {
		expectRule(t, c, "bash", "")
	}
}

// Phase 4 syntax gate: more text zsh rejects that mvdan's zsh parser reads as
// plain words, each checked with zsh -n.
func TestZshRejectedWords(t *testing.T) {
	for _, c := range []string{
		// Shell operators and open quotes in a glob group.
		"echo x(;)", "echo x(a&b)", "echo x(a>b)", "echo x(<1-5)", "echo x(a())", "echo x(a|')", `echo x(")`,
		"echo x(a)b(c;d)", "echo *(e:a;b:)",
		// Reserved words and an opening brace after an assignment.
		"A= {ls}", "A=1 {a,b}", "A=1 {(p)", "A=1 for", "A=1 while", "A=1 then", "A=1 esac", "A=1 function",
		"coproc A=1 repeat 1 ls", "coproc A=1 {ls", "coproc A=1 B=2 if",
		"nocorrect {a,b}", "nocorrect if", "nocorrect repeat 1 ls", "nocorrect A=1 {ls",
		"x=y(a;b)", "ls > x(<)", "for i in x(a;b); do ls; done", "echo x($a;b)", "echo x(`ls`;b)", "echo x($(ls);b)",
		// Precommands with nothing to run.
		"nocorrect", "nocorrect & ls", "nocorrect | cat", "coproc | cat", "coproc & ls",
		// Loop names.
		"for i# in a; do ls; done", "for a-b in a; do ls; done", "for ] in a; do ls; done",
	} {
		expectRule(t, c, "zsh", "parse-error")
	}
	for _, c := range []string{
		"echo x('b;c')", `echo x("b&c")`, `echo x(a\;b)`, "echo x($'a;b')", "echo x(<->)", "echo x(<-5>|b)",
		"echo x({a,b})", "echo *(e:'a;b':)", "echo x(a b)", "echo x(a)(b)",
		`A=1 "{a"`, `A=1 \{a`, "A=1 a{b", "A=1 in", "A=1 nocorrect", "coproc A=1 ls", "coproc", "coproc; ls",
		"nocorrect ls", "noglob {a,b}", "echo x($(ls;ls)|b)", "echo x(${a:-;}b)", "echo x($'a;b'|c)", `echo x("$(echo ";")"|c)`,
		"for 1 in a; do ls; done", "for i in a; do ls; done", "for a_1 b in a c; do ls; done",
	} {
		expectRule(t, c, "zsh", "")
	}
	for _, c := range []string{"A=1 {a,b}", "A=1 for", "nocorrect", "for i# in a; do ls; done"} {
		expectRule(t, c, "bash", "")
	}
}

// Phase 4 fuzz gate: su and runuser hand their -c string to a shell, and
// runuser -u runs a command as sudo does.
func TestSuCommands(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"su -c 'git push'", "su root -c 'git push'", "su - root -c 'git push origin'", "su -lc 'git push' root",
			"su -c'git push'", "su --command='git push'", "su --command 'git push' root", "su --com 'git push'",
			"su --session-command='git push'", "su -s /bin/zsh -c 'git push' root", "su root -- -c 'git push'",
			"su $user -c 'git push'", `su -c "cd $dir && git push"`, `su -c"cd $dir; git push"`,
			"sudo su -c 'git push'", "su -c 'su -c \"git push\"'",
			"runuser -c 'git push'", "runuser -l bob -c 'git push'", "runuser -u bob -- git push", "runuser -u bob git push",
		} {
			expectRule(t, c, d, "push")
		}
		for _, c := range []string{
			"su", "su -", "su root", "su -c 'git status'", "su -s /bin/sh -c ls root", "su -c", "su -g wheel root",
			"runuser -u bob -- git status", "runuser -u bob ls push", "echo su -c 'git push'",
		} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: mvdan's bash parser leaves the first assignment after
// coproc among the command's words.
func TestBashCoprocAssignments(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"bash -c 'coproc A=1 git push'", "bash -c 'coproc A=1 B=2 git push'", "bash -c 'coproc A=1 env git push'",
			"bash -c 'coproc A=1 git-push'",
			"bash -c 'coproc GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p'",
		} {
			expectRule(t, c, d, "push")
		}
		for _, c := range []string{"bash -c 'coproc A=1 git status'", "bash -c 'coproc A=1 ls'", "bash -c 'coproc A=1'"} {
			expectRule(t, c, d, "")
		}
	}
	expectRule(t, "coproc A=1 git push", "bash", "push")
}

// Phase 4 fuzz gate: watch and parallel join their words into shell code, so
// a word that can be several fields is split again there.
func TestWrapperCodeSplitsUnknownWords(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{"watch git -C *", "watch git -C $x status", "watch -n 1 git --git-dir $d log", "watch sudo -u $x ls"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{"watch ls *", "watch ls $x", "watch git log -- *.go", `watch "git -C $x status"`} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: the user's shell behind su may be zsh.
func TestSuZshCode(t *testing.T) {
	for _, d := range allDialects {
		expectRule(t, "su -c 'repeat 1 git push'", d, "push")
		expectRule(t, "su bob -c 'noglob git push'", d, "push")
		expectRule(t, "su -c 'repeat 1 git status'", d, "")
		expectRule(t, "su -c 'A=1 repeat 1 ls'", d, "")
	}
}

// Phase 4 fuzz gate: a default operand can hold a glob or another default
// that names Git.
func TestParameterDefaultOperands(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"${x:-g?t} push", "${x:-gi*} push", "${x:-${y:-git}} push", `"${x:-${y:-git}}" push`, "${x:=${y-git}} push",
			"${x:-|git} push",
		} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{
			"${x:-$y} push", "${x:-$(date)} ls", "${EDITOR:-vi} file", "${x:-${EDITOR:-vi}} push", "ls ${x:-*.go}",
			`"${x:-g?t}" push`, "${x:-status} push",
		} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: with kshglob, or in bash with extglob, @(git) names git.
// When bash cannot parse the command only the zsh reading sees the pattern.
func TestZshKshGlobPrefix(t *testing.T) {
	for _, c := range []string{
		"@(git) push; repeat 1 { ls; }", "sudo @(git) push; repeat 1 { ls; }", "g+(i)t push; repeat 1 { ls; }",
		"coproc x= @(git) push",
	} {
		if f := check(t, c, "zsh"); f == nil {
			t.Errorf("%q: want deny, got allow", c)
		}
	}
	for _, c := range []string{"x@(ls|cat) push; repeat 1 { ls; }", "ls @(a|b)"} {
		expectRule(t, c, "zsh", "")
	}
}

// Phase 4 fuzz gate: the output of echo or printf runs as a command also when
// only its start is literal, when it holds another substitution's output, or
// when other statements come first.
func TestPartlyLiteralSubstitutionOutput(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			`$(printf "git push$x")`, `$(echo "git push $x")`, `$(echo git push $x)`, `$(printf '%s\n' "git push $x")`,
			`$(echo "$(printf 'git push')")`, `$(echo $(echo git push))`, `$(echo "$(echo git)" push)`,
			`$(true; printf '%s\n' 'git push')`, "`echo \"$(true; printf '%s\\n' \"git push \\$x\")\"`",
			`"$(echo "$(echo git)")" push`, `$(printf %s "$(echo git)") push`,
			`$(echo git push; echo "ls $x")`, `$(printf git; printf %s -push)`, `$(date; echo git; echo push)`,
		} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{
			`$(echo $x)`, `$(echo "$msg") ls`, `$(echo "$(date)")`, `$(ls)`, `$(echo "git status $x")`,
			`"$(echo "git push $x")"`, `echo "$(echo "git push $x")"`, `msg=$(printf '%s\n' "git push $x")`,
			`ls $(echo "$dir/push")`,
		} {
			expectRule(t, c, d, "")
		}
	}
	// Reading nested output stays fast, and asks beyond its bound.
	nested := "ls"
	for range 200 {
		nested = "echo a $(" + nested + ")"
	}
	start := time.Now()
	expectRule(t, nested, "both", "")
	if f := check(t, "$("+nested+") push", "both"); f == nil {
		t.Error("nested output as a command: want deny, got allow")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("200 nested substitutions took %v", took)
	}
}

// Phase 4 fuzz gate: env takes every operand with = as an assignment, whatever
// its name and also after --. sudo takes them too, and more options after them.
func TestWrapperAssignmentOperands(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"env -- A=b git push", "env -i -- A=b C=d git push", "env '{A=b' git push", "env a-b=c git push", "env 1=2 git push",
			"env -- a-b=c git push", "env -- --x=y git push", "env -S '{A=b git push'", "env -S '-- A=b git push'",
			"env --split-string '{A='\\''x y'\\'' git push'",
			"sudo A=b git push", "sudo -- A=b git push", "sudo a-b=c git push", "sudo A=b -u root git push", "sudo A=b C=d git push",
			"sudo A=$x git push", "sudo -u bob A=b env -- C=d git push",
		} {
			expectRule(t, c, d, "push")
		}
		for _, c := range []string{"env -- A=b *", "sudo A=b *", "sudo -- A=b *", "env a-b=$x git push"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{
			"env -- A=b git status", "env a-b=c git status", "env -- A=b", "env a-b=c", "env -- git log a=b push",
			"sudo A=b git status", "sudo A=b", "sudo A=b -u root ls push", "sudo A=$x ls", "env -- ls x=git push", "env -- $x ls",
		} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: an unknown word after env -- may be empty and vanish.
func TestEnvUnknownOperandMayVanish(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{"env -- $g --x=y git push", "env -- $g --config-env=alias.p=V *", "env -- $g a-b=c git push"} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{"env -- $x ls", "env -- $x $y", "env -- $x a-b=c ls push"} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: unset gives no variable a new value, and read and its
// like write only the names they are given and their fixed defaults.
func TestConstantsAfterUnsetAndRead(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"g=git; unset x; $g push", "g=git; unset $y; $g push", "g=git; unset -v x; $g -C . push", "g=git; unset -f f; $g push",
			"g=git; read x; $g push", "g=git; read -r x y; $g push", "g=git; mapfile -t lines; $g push", "g=git; getopts ab o; $g push",
		} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{
			"g=ls; unset x; $g push", "g=git; unset x; $g status", "g=ls; read g; $g push", "g=ls; read $y; $g push", "unset x; $x push",
		} {
			expectRule(t, c, d, "")
		}
	}
}

// Phase 4 fuzz gate: zsh drops the backslash of an escape it does not know in
// $'...'; bash keeps it.
func TestZshUnknownANSICEscapes(t *testing.T) {
	for _, c := range []string{
		`git $'\push'`, `$'\git' push`, `git pu$'\sh'`, `s=$'\push'; git $s`, `git "$(echo $'\push')"`, `eval $'\git push'`,
	} {
		if f := check(t, c, "zsh"); f == nil {
			t.Errorf("%q: want deny, got allow", c)
		}
	}
	for _, c := range []string{`grep $'\d+\\push' x`, `echo $'\git push'`, `git log --grep $'\push'`, `git $'\status'`} {
		expectRule(t, c, "zsh", "")
	}
	// The second reading of a bash command is zsh.
	expectRule(t, `$'\git' push`, "bash", "push")
}

// The escapes are read as zsh reads them in every zsh reading, also the one
// behind a wrapper, where the code need not parse as zsh.
func TestZshUnknownANSICEscapesInWrapperCode(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			`su -s /usr/bin/zsh -c "git \$'\\push'"`, `su -c "\$'\\git' push"`, `runuser -c "git \$'\\push'"`,
			`zsh -c "git \$'\\push'"`, `sudo zsh -c "git \$'\\push'"`,
			"zsh <<'E'\ngit $'\\push'\nE",
		} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{`zsh -c "git \$'\\status'"`, `zsh -c "grep \$'\\d' push"`, `bash -c "git \$'\\push'"`} {
			expectRule(t, c, d, "")
		}
	}
}

// A write whose value is not known leaves the literal values of the same name
// possible, whichever comes first.
func TestConstantsBesideUnknownWrites(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"read g </dev/null; g=git; $g push", "g=$(cat x); g=git; $g push", "g=git; read g </dev/null; $g push",
			"for g in $x git; do $g push; done", "read s; s=push; git $s",
		} {
			if f := check(t, c, d); f == nil {
				t.Errorf("%q (%s): want deny, got allow", c, d)
			}
		}
		for _, c := range []string{"read g; $g push", "read g; g=ls; $g push", "g=$(cat x); g=git; $g status", "read g; g=git; echo $g push"} {
			expectRule(t, c, d, "")
		}
	}
}

// runuser takes -u inside a cluster and long options by any unique prefix.
func TestRunuserUserOption(t *testing.T) {
	for _, d := range allDialects {
		for _, c := range []string{
			"runuser --user=root git push", "runuser --user root git push", "runuser --us root git push", "runuser --u=root git push",
			"runuser -uroot git push", "runuser -pu root -- git push --force", "runuser -puroot git push",
			"runuser --us root --gr wheel git push",
		} {
			expectRule(t, c, d, "push")
		}
		for _, c := range []string{"runuser --us root git status", "runuser -pu root ls push", "runuser -g u root", "runuser --us root"} {
			expectRule(t, c, d, "")
		}
	}
}
