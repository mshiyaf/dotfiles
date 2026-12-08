package main

import (
	"fmt"
	"path"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

const maxDepth = 8
const maxAliasDepth = 5

// finding is a reason to deny. Rule names the check that fired, so a false
// positive is easy to report.
type finding struct {
	Rule   string
	Detail string
}

func (f *finding) String() string { return f.Rule + ": " + f.Detail }

type dialect int

const (
	bash dialect = iota
	zsh
)

func (d dialect) String() string {
	if d == zsh {
		return "zsh"
	}
	return "bash"
}

func (d dialect) lang() syntax.LangVariant {
	if d == zsh {
		return syntax.LangZsh
	}
	return syntax.LangBash
}

// reading is one parse of the command: a dialect, and whether a parse error in
// it denies (strict) or only skips that reading.
type reading struct {
	dialect dialect
	strict  bool
}

// readingsFor turns --dialect into the readings to run. The agent's own shell
// is strict; the other one is walked too when it parses, for extra coverage.
func readingsFor(name string) ([]reading, error) {
	switch name {
	case "zsh":
		return []reading{{zsh, true}, {bash, false}}, nil
	case "bash":
		return []reading{{bash, true}, {zsh, false}}, nil
	case "both", "":
		return []reading{{bash, true}, {zsh, true}}, nil
	}
	return nil, fmt.Errorf("unknown dialect %q", name)
}

// checkString decides a command string under every reading.
func checkString(src string, readings []reading) (f *finding) {
	defer func() {
		if r := recover(); r != nil {
			f = &finding{Rule: "panic", Detail: fmt.Sprint(r)}
		}
	}()
	for _, rd := range readings {
		if f := parseAndWalk(src, rd.dialect, rd.strict, 0); f != nil {
			return f
		}
	}
	return nil
}

// checkArgv decides a command given as an argv array (already split).
func checkArgv(argv []string, readings []reading) (f *finding) {
	defer func() {
		if r := recover(); r != nil {
			f = &finding{Rule: "panic", Detail: fmt.Sprint(r)}
		}
	}()
	for _, rd := range readings {
		w := &walker{dialect: rd.dialect, strict: rd.strict}
		vals := make([]value, len(argv))
		for i, a := range argv {
			vals[i] = knownValue(a)
		}
		if f := w.call(vals, nil); f != nil {
			return f
		}
	}
	// A one-element array may hold a whole command line.
	if len(argv) == 1 {
		return checkString(argv[0], readings)
	}
	return nil
}

// parseAndWalk parses src in one dialect and walks the tree. A parse error
// denies only when strict.
func parseAndWalk(src string, d dialect, strict bool, depth int) *finding {
	if depth > maxDepth {
		return &finding{Rule: "depth", Detail: fmt.Sprintf("code nested more than %d levels", maxDepth)}
	}
	parser := syntax.NewParser(syntax.Variant(d.lang()), syntax.KeepComments(false))
	file, err := parser.Parse(strings.NewReader(src), "")
	if err != nil {
		if strict {
			return &finding{Rule: "parse-error", Detail: "could not parse as " + d.String()}
		}
		return nil
	}
	if f := checkDollarContinuation(src, file); f != nil {
		return f
	}
	if f := checkHeredocContinuations(src, file); f != nil {
		return f
	}
	w := &walker{dialect: d, strict: strict, depth: depth}
	return w.stmts(file.Stmts)
}

type walker struct {
	dialect dialect
	strict  bool
	depth   int
}

func unsupported(n any) *finding {
	return &finding{Rule: "unsupported-syntax", Detail: fmt.Sprintf("unsupported syntax node %T", n)}
}

func (w *walker) stmts(list []*syntax.Stmt) *finding {
	for _, s := range list {
		if f := w.stmt(s); f != nil {
			return f
		}
	}
	return nil
}

func (w *walker) stmt(s *syntax.Stmt) *finding {
	if s == nil {
		return nil
	}
	for _, r := range s.Redirs {
		if f := w.word(r.Word); f != nil {
			return f
		}
		if f := w.word(r.Hdoc); f != nil {
			return f
		}
	}
	if call, ok := s.Cmd.(*syntax.CallExpr); ok {
		return w.callExpr(call, s.Redirs)
	}
	return w.command(s.Cmd)
}

// command visits every compound command and everything inside it, whether or
// not it would run. An unknown node type denies, so a parser upgrade cannot
// silently skip a new construct.
func (w *walker) command(c syntax.Command) *finding {
	switch x := c.(type) {
	case nil:
		return nil
	case *syntax.CallExpr:
		return w.callExpr(x, nil)
	case *syntax.IfClause:
		for ; x != nil; x = x.Else {
			if f := first(w.stmts(x.Cond), w.stmts(x.Then)); f != nil {
				return f
			}
		}
		return nil
	case *syntax.WhileClause:
		return first(w.stmts(x.Cond), w.stmts(x.Do))
	case *syntax.ForClause:
		return first(w.loop(x.Loop), w.stmts(x.Do))
	case *syntax.RepeatClause:
		return first(w.word(x.Count), w.stmts(x.Do))
	case *syntax.CaseClause:
		if f := w.word(x.Word); f != nil {
			return f
		}
		for _, item := range x.Items {
			for _, p := range item.Patterns {
				if f := w.word(p); f != nil {
					return f
				}
			}
			if f := w.stmts(item.Stmts); f != nil {
				return f
			}
		}
		return nil
	case *syntax.Block:
		return w.stmts(x.Stmts)
	case *syntax.Subshell:
		return w.stmts(x.Stmts)
	case *syntax.TryClause:
		return first(w.command(x.Try), w.command(x.Always))
	case *syntax.BinaryCmd:
		return first(w.stmt(x.X), w.stmt(x.Y))
	case *syntax.FuncDecl:
		// Every function body is walked as if called.
		if f := w.words(x.Args); f != nil {
			return f
		}
		return w.stmt(x.Body)
	case *syntax.ArithmCmd:
		return w.arithm(x.X)
	case *syntax.TestClause:
		return w.test(x.X)
	case *syntax.DeclClause:
		return first(w.assigns(x.Assigns), w.assigns(x.Args))
	case *syntax.LetClause:
		for _, e := range x.Exprs {
			if f := w.arithm(e); f != nil {
				return f
			}
		}
		return nil
	case *syntax.TimeClause:
		return w.stmt(x.Stmt)
	case *syntax.CoprocClause:
		return first(w.word(x.Name), w.stmt(x.Stmt))
	case *syntax.TestDecl:
		return first(w.word(x.Description), w.stmt(x.Body))
	}
	return unsupported(c)
}

func (w *walker) loop(l syntax.Loop) *finding {
	switch x := l.(type) {
	case nil:
		return nil
	case *syntax.WordIter:
		return w.words(x.Items)
	case *syntax.CStyleLoop:
		return first(w.arithm(x.Init), w.arithm(x.Cond), w.arithm(x.Post))
	}
	return unsupported(l)
}

func (w *walker) assigns(list []*syntax.Assign) *finding {
	for _, a := range list {
		if a == nil {
			continue
		}
		if f := first(w.arithm(a.Index), w.word(a.Value)); f != nil {
			return f
		}
		if a.Array != nil {
			for _, e := range a.Array.Elems {
				if f := first(w.arithm(e.Index), w.word(e.Value)); f != nil {
					return f
				}
			}
		}
	}
	return nil
}

func (w *walker) words(list []*syntax.Word) *finding {
	for _, x := range list {
		if f := w.word(x); f != nil {
			return f
		}
	}
	return nil
}

// word visits every substitution inside a word.
func (w *walker) word(x *syntax.Word) *finding {
	if x == nil {
		return nil
	}
	for _, p := range x.Parts {
		if f := w.part(p); f != nil {
			return f
		}
	}
	return nil
}

func (w *walker) part(p syntax.WordPart) *finding {
	switch x := p.(type) {
	case *syntax.Lit, *syntax.SglQuoted, *syntax.ExtGlob:
		return nil
	case *syntax.DblQuoted:
		for _, q := range x.Parts {
			if f := w.part(q); f != nil {
				return f
			}
		}
		return nil
	case *syntax.ParamExp:
		if x.NestedParam != nil {
			if f := w.part(x.NestedParam); f != nil {
				return f
			}
		}
		if f := w.arithm(x.Index); f != nil {
			return f
		}
		for _, s := range x.Subscripts {
			if f := w.arithm(s); f != nil {
				return f
			}
		}
		if x.Slice != nil {
			if f := first(w.arithm(x.Slice.Offset), w.arithm(x.Slice.Length)); f != nil {
				return f
			}
		}
		if x.Repl != nil {
			if f := first(w.word(x.Repl.Orig), w.word(x.Repl.With)); f != nil {
				return f
			}
		}
		if x.Exp != nil {
			return w.word(x.Exp.Word)
		}
		return nil
	case *syntax.CmdSubst:
		return w.stmts(x.Stmts)
	case *syntax.ArithmExp:
		return w.arithm(x.X)
	case *syntax.ProcSubst:
		return w.stmts(x.Stmts)
	case *syntax.BraceExp:
		return w.words(x.Elems)
	}
	return unsupported(p)
}

func (w *walker) arithm(e syntax.ArithmExpr) *finding {
	switch x := e.(type) {
	case nil:
		return nil
	case *syntax.Word:
		return w.word(x)
	case *syntax.BinaryArithm:
		return first(w.arithm(x.X), w.arithm(x.Y))
	case *syntax.UnaryArithm:
		return w.arithm(x.X)
	case *syntax.ParenArithm:
		return w.arithm(x.X)
	case *syntax.FlagsArithm:
		return w.arithm(x.X)
	case *syntax.CallArithm:
		for _, a := range x.Args {
			if f := w.arithm(a); f != nil {
				return f
			}
		}
		return nil
	}
	return unsupported(e)
}

func (w *walker) test(e syntax.TestExpr) *finding {
	switch x := e.(type) {
	case nil:
		return nil
	case *syntax.Word:
		return w.word(x)
	case *syntax.BinaryTest:
		return first(w.test(x.X), w.test(x.Y))
	case *syntax.UnaryTest:
		return w.test(x.X)
	case *syntax.ParenTest:
		return w.test(x.X)
	}
	return unsupported(e)
}

// first returns the first finding. All arguments are evaluated (walks have no
// side effects), which keeps the switch above short.
func first(fs ...*finding) *finding {
	for _, f := range fs {
		if f != nil {
			return f
		}
	}
	return nil
}

// callExpr walks a simple command: its assignments and words for substitutions,
// then the command itself.
func (w *walker) callExpr(c *syntax.CallExpr, redirs []*syntax.Redirect) *finding {
	if f := first(w.assigns(c.Assigns), w.words(c.Args)); f != nil {
		return f
	}
	vals := make([]value, len(c.Args))
	for i, a := range c.Args {
		vals[i] = evalWord(a)
	}
	return w.call(vals, redirs)
}

var shells = map[string]dialect{"bash": bash, "sh": bash, "dash": bash, "ksh": bash, "zsh": zsh}

// call decides a simple command from its evaluated words.
func (w *walker) call(args []value, redirs []*syntax.Redirect) *finding {
	args, extra, ok := unwrap(args)
	for _, code := range extra {
		// env -S splits its string into words and runs them; parse it as code.
		if f := parseAndWalk(code, w.dialect, w.strict, w.depth+1); f != nil {
			return f
		}
	}
	if !ok || len(args) == 0 || !args[0].known {
		// An unknown command name is not read as git (Phase 2 adds that).
		return nil
	}
	prog := path.Base(strings.TrimPrefix(args[0].text, "="))
	switch {
	case prog == "git":
		return w.git(args[1:], nil, 0)
	case prog == "git-push":
		return pushFound("git-push")
	case prog == "eval":
		return w.eval(args[1:])
	}
	if d, ok := shells[prog]; ok {
		return w.shell(d, args[1:], redirs)
	}
	return nil
}

func pushFound(how string) *finding {
	return &finding{Rule: "push", Detail: "this command publishes commits to a remote (" + how + ")"}
}

// eval joins its arguments with spaces and runs them as code.
func (w *walker) eval(args []value) *finding {
	parts := make([]string, 0, len(args))
	for _, a := range args {
		if !a.known {
			// Code with unknown parts is Phase 3 (the mention rule).
			return nil
		}
		parts = append(parts, a.text)
	}
	return parseAndWalk(strings.Join(parts, " "), w.dialect, w.strict, w.depth+1)
}

// shell handles bash/sh/zsh/...: a -c string, or code on stdin from a heredoc
// or here-string, is parsed in that shell's dialect. The shell is named, so its
// own parse errors deny regardless of the outer reading.
func (w *walker) shell(d dialect, args []value, redirs []*syntax.Redirect) *finding {
	code, hasC, script := shellCommandString(args)
	if hasC {
		if code == nil || !code.known {
			return nil
		}
		return parseAndWalk(code.text, d, true, w.depth+1)
	}
	if script {
		return nil
	}
	for _, r := range redirs {
		var body *syntax.Word
		switch r.Op {
		case syntax.WordHdoc:
			body = r.Word
		case syntax.Hdoc, syntax.DashHdoc:
			body = r.Hdoc
		default:
			continue
		}
		v := evalWord(body)
		if body == nil || !v.known {
			continue
		}
		if f := parseAndWalk(v.text, d, true, w.depth+1); f != nil {
			return f
		}
	}
	return nil
}

// shellCommandString finds the -c argument of a shell. hasC is true when a -c
// flag was seen; script is true when a script file argument follows instead.
func shellCommandString(args []value) (code *value, hasC, script bool) {
	i := 0
	for i < len(args) {
		a := args[i]
		if !a.known {
			break
		}
		t := a.text
		if t == "--" || t == "-" {
			i++
			break
		}
		if strings.HasPrefix(t, "--") {
			if t == "--rcfile" || t == "--init-file" || t == "--emulate" {
				i += 2
			} else {
				i++
			}
			continue
		}
		if len(t) > 1 && (t[0] == '-' || t[0] == '+') {
			consumed := 1
			for k := 1; k < len(t); k++ {
				if t[k] == 'c' && t[0] == '-' {
					hasC = true
				} else if t[k] == 'o' || t[k] == 'O' {
					// The option name is attached (-xoshwordsplit) or the next word.
					if k == len(t)-1 {
						consumed++
					}
					break
				}
			}
			i += consumed
			continue
		}
		break
	}
	if hasC {
		if i < len(args) {
			return &args[i], true, false
		}
		return nil, true, false
	}
	return nil, false, i < len(args)
}

// Wrappers whose options are skipped before the real command (Phase 1 basics;
// Phase 3 adds the full table).
type wrapper struct {
	short string          // short options that take a value
	long  map[string]bool // long options that take a value
	after int             // positional words to skip after the options (timeout's duration)
}

var wrappers = map[string]wrapper{
	"sudo":      {short: "ugpChDrtTUR", long: set("user", "group", "prompt", "chdir", "host", "role", "type", "close-from", "command-timeout", "other-user")},
	"doas":      {short: "uC"},
	"command":   {},
	"exec":      {short: "a"},
	"builtin":   {},
	"nohup":     {},
	"setsid":    {},
	"noglob":    {},
	"nocorrect": {},
	"-":         {},
	"time":      {short: "fo", long: set("format", "output")},
	"nice":      {short: "n", long: set("adjustment")},
	"timeout":   {short: "sk", long: set("signal", "kill-after"), after: 1},
}

func set(names ...string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}

// unwrap strips assignments-free wrappers (sudo, env, command, ...). It returns
// the remaining words, strings to parse as code (env -S), and ok=false when an
// option word is unknown so the command position cannot be found.
func unwrap(args []value) ([]value, []string, bool) {
	var extra []string
	for n := 0; n < 16 && len(args) > 0; n++ {
		if !args[0].known {
			return args, extra, true
		}
		prog := path.Base(args[0].text)
		rest := args[1:]
		if prog == "env" {
			var code []string
			var ok bool
			args, code, ok = unwrapEnv(rest)
			extra = append(extra, code...)
			if !ok {
				return nil, extra, false
			}
			continue
		}
		if prog == "command" {
			for _, a := range rest {
				if a.known && (a.text == "-v" || a.text == "-V") {
					return nil, extra, true
				}
				if !a.known || !strings.HasPrefix(a.text, "-") {
					break
				}
			}
		}
		wr, ok := wrappers[prog]
		if !ok {
			return args, extra, true
		}
		i, ok := skipOptions(rest, wr.short, wr.long)
		if !ok {
			return nil, extra, false
		}
		i += wr.after
		if i > len(rest) {
			i = len(rest)
		}
		args = rest[i:]
	}
	return args, extra, true
}

// skipOptions returns how many leading option words (and their values) to skip.
func skipOptions(args []value, short string, long map[string]bool) (int, bool) {
	i := 0
	for i < len(args) {
		a := args[i]
		if !a.known {
			return i, false
		}
		t := a.text
		switch {
		case t == "--":
			return i + 1, true
		case strings.HasPrefix(t, "--"):
			if !strings.Contains(t, "=") && long[t[2:]] {
				i += 2
			} else {
				i++
			}
		case strings.HasPrefix(t, "-") && len(t) > 1:
			if len(t) > 2 && strings.IndexByte(short, t[1]) >= 0 {
				i++
			} else if strings.IndexByte(short, t[len(t)-1]) >= 0 {
				i += 2
			} else {
				i++
			}
		default:
			return i, true
		}
	}
	return min(i, len(args)), true
}

func unwrapEnv(args []value) ([]value, []string, bool) {
	var extra []string
	i := 0
	for i < len(args) {
		a := args[i]
		if !a.known {
			return nil, extra, false
		}
		t := a.text
		switch {
		case t == "-S" || t == "--split-string":
			if i+1 < len(args) {
				if !args[i+1].known {
					return nil, extra, false
				}
				extra = append(extra, args[i+1].text)
			}
			i += 2
		case strings.HasPrefix(t, "--split-string="):
			extra = append(extra, strings.SplitN(t, "=", 2)[1])
			i++
		case len(t) > 1 && t[0] == '-' && t[1] != '-' && strings.Contains(t[1:], "S"):
			// A cluster such as -iS: the split string is attached or the next word.
			if attached := t[strings.Index(t, "S")+1:]; attached != "" {
				extra = append(extra, attached)
				i++
			} else if i+1 < len(args) {
				if !args[i+1].known {
					return nil, extra, false
				}
				extra = append(extra, args[i+1].text)
				i += 2
			} else {
				i++
			}
		case t == "--":
			return args[i+1:], extra, true
		case strings.HasPrefix(t, "--"):
			if !strings.Contains(t, "=") && (t == "--unset" || t == "--chdir") {
				i += 2
			} else {
				i++
			}
		case len(t) > 1 && t[0] == '-':
			if len(t) == 2 && strings.ContainsRune("uCP", rune(t[1])) {
				i += 2
			} else {
				i++
			}
		case isAssignment(t):
			i++
		default:
			return args[i:], extra, true
		}
	}
	return nil, extra, true
}

func isAssignment(t string) bool {
	eq := strings.IndexByte(t, '=')
	if eq <= 0 {
		return false
	}
	name := strings.TrimSuffix(t[:eq], "+")
	for k, c := range name {
		if !(c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || k > 0 && c >= '0' && c <= '9') {
			return false
		}
	}
	return name != ""
}

// Git global options that take the next word as their value.
var gitValueOpts = set("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source")

// git decides a git invocation from the words after "git". aliases holds
// -c alias.NAME=VALUE seen so far; an empty-string value marks an alias whose
// value is not known.
func (w *walker) git(args []value, aliases map[string]*string, aliasDepth int) *finding {
	if aliases == nil {
		aliases = map[string]*string{}
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !a.known && !a.multi && strings.HasPrefix(a.prefix, "--") && strings.Contains(a.prefix, "=") {
			// --git-dir="$d/.git": a long option with its value attached, one field.
			continue
		}
		if !a.known {
			// An expansion, glob or brace where git expects an option or the
			// subcommand may be push, or may vanish so a later word is.
			return &finding{Rule: "git-unknown-subcommand", Detail: "a git option or subcommand that is not plain text"}
		}
		t := a.text
		if !strings.HasPrefix(t, "-") || t == "-" {
			return w.gitSubcommand(t, args[i+1:], aliases, aliasDepth)
		}
		name, val, hasEq := strings.Cut(t, "=")
		if t == "--exec-path" {
			// Ambiguous: a flag, or (per older docs) a spaced value. Check both.
			return first(w.git(args[i+1:], aliases, aliasDepth), w.git(args[min(i+2, len(args)):], aliases, aliasDepth))
		}
		if !hasEq && gitValueOpts[t] {
			if i+1 >= len(args) {
				return nil
			}
			v := args[i+1]
			if v.multi {
				// The value may split into several words, one of them push.
				return &finding{Rule: "git-option-fields", Detail: "a git option value that may split into several words"}
			}
			switch {
			case t == "-c" && strings.HasPrefix(v.text, "alias."):
				key, aval, _ := strings.Cut(strings.TrimPrefix(v.text, "alias."), "=")
				if v.known {
					aliases[key] = &aval
				} else {
					aliases[key] = nil
				}
			case t == "--config-env" && strings.HasPrefix(v.text, "alias."):
				key, _, _ := strings.Cut(strings.TrimPrefix(v.text, "alias."), "=")
				aliases[key] = nil
			}
			i++
			continue
		}
		if hasEq && name == "--config-env" && strings.HasPrefix(val, "alias.") {
			key, _, _ := strings.Cut(strings.TrimPrefix(val, "alias."), "=")
			aliases[key] = nil
		}
	}
	return nil
}

var gitPushNames = set("push", "git-push")

func (w *walker) gitSubcommand(sub string, rest []value, aliases map[string]*string, aliasDepth int) *finding {
	if gitPushNames[sub] {
		return pushFound("git " + sub)
	}
	val, isAlias := aliases[sub]
	if !isAlias {
		return nil
	}
	if val == nil {
		return &finding{Rule: "git-alias-unknown", Detail: "a git alias whose value is not known: " + sub}
	}
	if aliasDepth >= maxAliasDepth {
		return &finding{Rule: "git-alias-depth", Detail: "git aliases nested too deep"}
	}
	if strings.HasPrefix(*val, "!") {
		// A shell alias: git runs it with sh -c.
		return parseAndWalk(strings.TrimPrefix(*val, "!"), bash, true, w.depth+1)
	}
	words := strings.Fields(*val)
	vals := make([]value, 0, len(words)+len(rest))
	for _, x := range words {
		vals = append(vals, knownValue(x))
	}
	// git does not expand an alias into itself; copy so other readings keep it.
	inner := make(map[string]*string, len(aliases))
	for k, v := range aliases {
		if k != sub {
			inner[k] = v
		}
	}
	return w.git(append(vals, rest...), inner, aliasDepth+1)
}
