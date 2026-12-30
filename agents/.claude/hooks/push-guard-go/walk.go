package main

import (
	"fmt"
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
		return []reading{{dialect: zsh, strict: true}, {dialect: bash}}, nil
	case "bash":
		return []reading{{dialect: bash, strict: true}, {dialect: zsh}}, nil
	case "both", "":
		return []reading{{dialect: bash, strict: true}, {dialect: zsh, strict: true}}, nil
	}
	return nil, fmt.Errorf("unknown dialect %q", name)
}

// checkString decides a command string under every reading.
func (in *inspection) checkString(src string, readings []reading) (f *finding) {
	defer func() {
		if r := recover(); r != nil {
			f = &finding{Rule: "panic", Detail: fmt.Sprint(r)}
		}
	}()
	for _, rd := range readings {
		if f := in.parseAndWalk(src, rd.dialect, rd.strict, 0, gitContext{}); f != nil {
			return f
		}
	}
	return nil
}

// checkArgv decides a command given as an argv array (already split).
func (in *inspection) checkArgv(argv []string, readings []reading) (f *finding) {
	defer func() {
		if r := recover(); r != nil {
			f = &finding{Rule: "panic", Detail: fmt.Sprint(r)}
		}
	}()
	for _, rd := range readings {
		w := &walker{dialect: rd.dialect, strict: rd.strict, inspection: in, inference: in.inference}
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
		return in.checkString(argv[0], readings)
	}
	return nil
}

// parseAndWalk parses src in one dialect and walks the tree. A parse error
// denies only when strict.
func (in *inspection) parseAndWalk(src string, d dialect, strict bool, depth int, base gitContext) *finding {
	return in.walkSource(src, d, strict, depth, base, nil)
}

func (in *inspection) walkSource(src string, d dialect, strict bool, depth int, base gitContext, aliasArgs []value) *finding {
	if depth > maxDepth {
		return &finding{Rule: "depth", Detail: fmt.Sprintf("code nested more than %d levels", maxDepth)}
	}
	// Git appends a quoted positional expansion to shell alias code. Parse
	// that suffix as shell syntax, keeping the argument values out of the code.
	aliasArgsAt := len(src) + 1
	if len(aliasArgs) > 0 {
		src += ` "$@"`
	}
	if in.inference && !base.elsewhere {
		if in.sources == nil {
			in.sources = map[string]bool{}
		}
		in.sources[src] = true
	}
	parser := syntax.NewParser(syntax.Variant(d.lang()), syntax.KeepComments(false))
	file, err := parser.Parse(strings.NewReader(src), "")
	if err != nil {
		if strict {
			return &finding{Rule: "parse-error", Detail: "could not parse as " + d.String()}
		}
		if !base.generated {
			return nil
		}
		if in.inference && !base.elsewhere && gitOptionVariable.MatchString(src) {
			// Nothing reads the rest: bash -c "A[1]=2 git -C $x log".
			in.inherited, in.oldDenial = true, true
		}
		// The shell runs the statements before the error.
		file = &syntax.File{Stmts: stmtsBeforeError(src, d)}
		if len(file.Stmts) == 0 {
			return nil
		}
	}
	if in.forms && d == zsh {
		var ok bool
		if src, file, ok = spacedBraces(src, file); !ok && strict {
			return &finding{Rule: "parse-error", Detail: "could not parse as zsh after a brace or nocorrect"}
		}
	}
	if f := checkDollarContinuation(src, file); f != nil {
		return f
	}
	if f := checkHeredocContinuations(src, file); f != nil {
		return f
	}
	if f := checkBackquoteNesting(src, file); f != nil {
		return f
	}
	if f := checkHeredocSubstitutions(src, file); f != nil {
		return f
	}
	if d == zsh && strict {
		if f := checkZshRejected(file); f != nil {
			return f
		}
		if in.inference {
			if f := checkZshWords(file); f != nil {
				return f
			}
		}
	}
	if d == zsh && in.inference {
		dropUnknownEscapes(file)
	}
	if base.generated {
		markUnknownFields(file)
	}
	if in.inference {
		if f := in.commentsOff(src, d, depth+1, base); f != nil {
			return f
		}
		if f := in.gluedComments(src, d, depth+1, base); f != nil {
			return f
		}
	}
	constants, arrays, literals, indirectCalls, cwdChanged := collectConstants(file, in.inference)
	constants.inheritConstants(base.vars)
	in.pushText = in.pushText || mentionsPush(strings.ReplaceAll(src, unknownField, ""))
	args, outer := base.args, base
	base.args, base.interactive, base.aliasesDone, base.functionsDone, base.evalRounds = nil, false, false, false, 0
	w := &walker{
		dialect: d, strict: strict, depth: depth, inspection: in, base: base, inference: in.inference,
		constants: constants, arrays: arrays, arrayLiterals: literals, cwdChanged: cwdChanged,
		functions: collectFunctions(file), indirectCalls: indirectCalls,
		aliasArgsAt: aliasArgsAt, aliasArgs: aliasArgs, positionals: args,
		file: file, fileText: src, assigned: new(map[string][]syntax.Node),
		settled: new(map[*syntax.ParamExp][]string),
	}
	if in.inference {
		w.unclear = w.unclearVars()
		if w.functions != nil && len(w.functions.byName["echo"])+len(w.functions.byName["printf"]) > 0 {
			w.base.ownPrinters, outer.ownPrinters = true, true
		}
		if f := w.aliasCode(src, outer); f != nil {
			return f
		}
		if in.forms {
			w.forms = w.collectForms(src)
			if f := w.functionCode(src, outer); f != nil {
				return f
			}
			if f := w.evalReplaced(src, outer); f != nil {
				return f
			}
		}
		if redirs := execRedirects(file); len(redirs) > 0 {
			w = w.withInput(codeInput{redirs: redirs})
		}
	}
	if depth == 0 && len(file.Stmts) == 1 {
		w.initEval = shellInitEval(file.Stmts[0])
	}
	if f := w.stmts(file.Stmts); f != nil {
		return f
	}
	return w.unboundFunctions()
}

type walker struct {
	dialect       dialect
	strict        bool
	inference     bool
	depth         int
	outputDepth   int // nested substitutions whose output is being read
	constants     constants
	arrays        map[string]bool
	arrayLiterals map[string]arrayLiteral
	indirectCalls []*syntax.ParamExp
	functions     *functionScan
	positionals   []value // nil when the current argument list is unknown
	callArgs      []value // the current function call's arguments, known or not
	cwdChanged    bool
	inspection    *inspection
	base          gitContext
	aliasArgsAt   int
	aliasArgs     []value
	stdin         value
	initEval      *syntax.CallExpr
	file          *syntax.File
	fileText      string                         // the text of file
	printDepth    int                            // see printedByCode
	unclear       map[string]bool                // see unclearVars
	readTraps     bool                           // printedTexts also reads traps
	sawTrap       *bool                          // set when printedTexts skips one
	assigned      *map[string][]syntax.Node      // what each variable is assigned, once needed
	current       *syntax.Stmt                   // the statement being walked
	forms         *formState                     // nil unless this walk reads the zsh forms
	settled       *map[*syntax.ParamExp][]string // see settledValues, once needed
	laterRead     bool                           // laterWords reads every word already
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
	return w.stmtWithInput(s, value{})
}

func (w *walker) stmtWithInput(s *syntax.Stmt, stdin value) *finding {
	if s == nil {
		return nil
	}
	if w.inference {
		child := *w
		w = &child
		w.current = s
		if redirs := inputRedirects(s.Redirs); len(redirs) > 0 {
			w = w.withInput(codeInput{redirs: redirs})
		}
	}
	for _, r := range s.Redirs {
		if f := w.word(r.Word); f != nil {
			return f
		}
		if f := w.word(r.Hdoc); f != nil {
			return f
		}
	}
	if len(s.Redirs) > 0 {
		// A redirect can replace the pipe with a different input source.
		stdin = value{}
	}
	switch cmd := s.Cmd.(type) {
	case *syntax.CallExpr:
		return w.callExpr(cmd, s.Redirs, stdin)
	case *syntax.BinaryCmd:
		if isPipe(cmd) {
			y := w
			if w.inference {
				y = w.withInput(codeInput{stmts: []*syntax.Stmt{cmd.X}})
			}
			f := first(w.stmtWithInput(cmd.X, stdin), y.stmtWithInput(cmd.Y, pipelineOutput(cmd.X)))
			if f == nil && w.base.ownPrinters {
				// The producer may print something else.
				f = y.apart(func(y *walker) *finding { return y.stmtWithInput(cmd.Y, value{}) })
			}
			return f
		}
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
		return w.callExpr(x, nil, value{})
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
		if x.Name != nil || len(x.Names) > 0 {
			// Named bodies are checked at their call sites, with an
			// unknown argument list for any unresolved invocation.
			return nil
		}
		child := *w
		child.positionals = nil
		return first(w.words(x.Args), child.stmt(x.Body))
	case *syntax.ArithmCmd:
		return w.arithm(x.X)
	case *syntax.TestClause:
		return w.test(x.X)
	case *syntax.DeclClause:
		return first(w.assigns(x.Assigns), w.assigns(x.Args), w.declaredCode(x))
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
		if w.inference {
			// Any later command can write to a coprocess.
			w = w.withInput(codeInput{stmts: w.file.Stmts})
			if x.Name != nil && x.Stmt != nil && x.Stmt.Cmd == nil {
				// mvdan's bash parser takes a one-word command before a
				// redirect for the coprocess name.
				stmt := *x.Stmt
				stmt.Cmd = &syntax.CallExpr{Args: []*syntax.Word{x.Name}}
				return w.stmt(&stmt)
			}
		}
		return first(w.word(x.Name), w.stmt(x.Stmt), w.coprocAssignments(x.Stmt))
	case *syntax.TestDecl:
		return first(w.word(x.Description), w.stmt(x.Body))
	}
	return unsupported(c)
}

// coprocAssignments reads the command after a leading assignment that mvdan's
// bash parser keeps among a coproc's words.
func (w *walker) coprocAssignments(s *syntax.Stmt) *finding {
	call, ok := s.Cmd.(*syntax.CallExpr)
	if !w.inference || !ok {
		return nil
	}
	for _, args := range w.expandWords(call.Args) {
		child := skipLiteralAssignments(args)
		if len(child) == len(args) {
			continue
		}
		ctx := w.base
		for _, a := range args[:len(args)-len(child)] {
			name, val, _ := strings.Cut(a.text, "=")
			ctx = ctx.withEnv(name, knownValue(val))
		}
		if f := w.operandsCode(args[:len(args)-len(child)], ctx); f != nil {
			return f
		}
		ctx = ctx.withAssignments(call.Assigns)
		ctx.shellChanged = ctx.shellChanged || w.aliasContextChanged(ctx.env[len(w.base.env):])
		if f := w.callWithContext(child, s.Redirs, ctx, 0); f != nil {
			return f
		}
	}
	return nil
}

func (w *walker) loop(l syntax.Loop) *finding {
	switch x := l.(type) {
	case nil:
		return nil
	case *syntax.WordIter:
		return first(w.words(x.Items), w.loopCode(x))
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
		if f := first(w.arithm(a.Index), w.word(a.Value), w.assignedCode(a)); f != nil {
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
		if f := first(w.part(p), w.globGroup(p), w.qualifierCode(p), w.globValue(p)); f != nil {
			return f
		}
	}
	return nil
}

// globGroup visits the substitutions inside a zsh glob group or an extended
// glob, whose text mvdan keeps as one literal. The shell runs them before it
// matches the pattern. Quotes are not read, so a single-quoted substitution is
// visited too.
func (w *walker) globGroup(p syntax.WordPart) *finding {
	if !w.inference {
		return nil
	}
	var text string
	switch x := p.(type) {
	case *syntax.Lit:
		if !isGlobGroup(x) {
			return nil
		}
		text = x.Value
	case *syntax.ExtGlob:
		text = x.Pattern.Value
	}
	// The here-document reading finds every $ and ` expansion. A process
	// substitution runs its code just as a command substitution does.
	text = strings.NewReplacer("<(", " $(", ">(", " $(").Replace(text)
	if !strings.ContainsAny(text, "$`") {
		return nil
	}
	parser := syntax.NewParser(syntax.Variant(w.dialect.lang()))
	doc, err := parser.Document(strings.NewReader(text))
	if err != nil {
		return &finding{Rule: "parse-error", Detail: "could not parse a glob group as " + w.dialect.String()}
	}
	for _, part := range doc.Parts {
		if f := w.part(part); f != nil {
			return f
		}
	}
	return nil
}

// isGlobGroup reports a literal holding a whole zsh glob group. An unquoted
// parenthesis cannot start any other literal part of a word.
func isGlobGroup(lit *syntax.Lit) bool {
	return strings.HasPrefix(lit.Value, "(") && strings.HasSuffix(lit.Value, ")")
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
		if f := w.expandedAgain(x); f != nil {
			return f
		}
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
			return first(w.word(x.Exp.Word), w.defaultCode(x))
		}
		return nil
	case *syntax.CmdSubst:
		return w.stmts(x.Stmts)
	case *syntax.ArithmExp:
		return w.arithm(x.X)
	case *syntax.ProcSubst:
		if w.inference && x.Op == syntax.CmdOut {
			return w.outputSubst(x)
		}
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
func (w *walker) callExpr(c *syntax.CallExpr, redirs []*syntax.Redirect, stdin value) *finding {
	if f := first(w.assigns(c.Assigns), w.words(c.Args)); f != nil {
		return f
	}
	if c == w.initEval {
		return nil
	}
	ctx := w.base.withAssignments(c.Assigns)
	ctx.shellChanged = ctx.shellChanged || w.aliasContextChanged(ctx.env[len(w.base.env):])
	call := *w
	call.stdin = stdin
	for _, args := range w.expandWords(c.Args) {
		if f := call.callWithContext(args, redirs, ctx, 0); f != nil {
			return f
		}
	}
	return nil
}

var shells = map[string]dialect{"bash": bash, "sh": bash, "dash": bash, "ksh": bash, "zsh": zsh}

const publishes = "this command publishes commits to a remote"

func pushFound(how string) *finding {
	return &finding{Rule: "push", Detail: publishes + " (" + how + ")"}
}

// eval reads its arguments as code, with a second reading for one leading --.
func (w *walker) eval(args []value, ctx gitContext) *finding {
	if f := w.evalCode(args, ctx); f != nil {
		return f
	}
	if len(args) > 0 && args[0].known && args[0].text == "--" {
		return w.evalCode(args[1:], ctx)
	}
	return nil
}

func (w *walker) evalCode(args []value, ctx gitContext) *finding {
	parts := make([]string, 0, len(args))
	for _, a := range args {
		if a.limited {
			return &finding{Rule: "word-limit", Detail: "eval arguments exceeded the expansion limit"}
		}
		if !a.known {
			return &finding{Rule: "eval-unknown", Detail: "an eval argument can supply a publishing command"}
		}
		parts = append(parts, a.text)
	}
	return w.inspection.parseAndWalk(strings.Join(parts, " "), w.dialect, w.strict, w.depth+1, w.childContext(ctx))
}

// shell handles bash/sh/zsh/...: a -c string, or code on stdin from a heredoc
// or here-string, is parsed in that shell's dialect. Inferred heredoc code is
// parsed leniently when the executable itself could be something else.
func (w *walker) shell(d dialect, args []value, redirs []*syntax.Redirect, ctx gitContext, namedShell bool) *finding {
	if limitedArgs(args) {
		return wordLimitArgs()
	}
	code, hasC, script := shellCommandString(args)
	if hasC {
		if code != nil && code.limited {
			return &finding{Rule: "word-limit", Detail: "shell command exceeded the expansion limit"}
		}
		if code != nil && w.inference {
			return w.shellCode(*code, args, d, ctx)
		}
		if code == nil || !code.known {
			return nil
		}
		return w.inspection.parseAndWalk(code.text, d, true, w.depth+1, ctx)
	}
	if script {
		if w.inference {
			return w.shellScript(args, d, ctx)
		}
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
		if body == nil {
			continue
		}
		strict := true
		var v value
		if w.inference && r.Op != syntax.WordHdoc {
			v = evalHeredoc(r)
			strict = namedShell
		} else {
			v = evalWord(body)
		}
		if !v.known {
			continue
		}
		if f := w.inspection.parseAndWalk(v.text, d, strict, w.depth+1, w.childContext(ctx)); f != nil {
			return f
		}
	}
	if w.inference {
		ctx.interactive = interactiveShell(args)
		return first(w.startupFile(args, d, ctx), w.inputCode(d, ctx))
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

// Wrappers whose options are skipped before the real command.
type wrapper struct {
	short string          // short options that take a value
	long  map[string]bool // long options that take a value
	after int             // wrapper operands before the child command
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
	"stdbuf":    {short: "ioe", long: set("input", "output", "error")},
	"xargs":     {short: "aEILnPs", long: set("arg-file", "eof", "replace", "max-lines", "max-args", "max-procs", "max-chars", "process-slot-var", "delimiter")},
	"timeout":   {short: "sk", long: set("signal", "kill-after"), after: 1},
	"ionice":    {short: "cnpPu", long: set("class", "classdata", "pid", "pgid", "uid")},
	"chrt":      {short: "TPD", long: set("sched-runtime", "sched-period", "sched-deadline")},
	"taskset":   {after: 1},
	"flock":     {short: "wEc", long: set("timeout", "wait", "conflict-exit-code", "command", "start", "length"), after: 1},
	"watch":     {short: "nqs", long: set("interval", "equexit", "shotsdir")},
	"script":    {short: "cIOBTmEo", long: set("command", "log-in", "log-out", "log-io", "log-timing", "logging-format", "echo", "output-limit")},
	"parallel": {short: "aCdEHIjJLnNPsSW", long: set(
		"arg-file", "argfile", "arg-sep", "argsep", "arg-file-sep", "argfilesep",
		"jobs", "max-procs", "maxprocs", "sshlogin", "sshloginfile", "slf", "ssh",
		"workdir", "work-dir", "wd", "env", "profile", "id", "nice", "retries",
		"timeout", "delay", "ssh-delay", "halt", "halt-on-error", "limit",
		"joblog", "results", "tmpdir", "rpl", "replace", "delimiter", "col-sep", "colsep",
		"header", "tagstring", "tag-string", "max-args", "max-replace-args",
		"block", "block-size", "recstart", "recend", "filter", "group-by",
	)},
}

func set(names ...string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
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

func stmtsBeforeError(src string, d dialect) []*syntax.Stmt {
	var stmts []*syntax.Stmt
	parser := syntax.NewParser(syntax.Variant(d.lang()), syntax.KeepComments(false))
	_ = parser.Stmts(strings.NewReader(src), func(s *syntax.Stmt) bool {
		stmts = append(stmts, s)
		return true
	})
	return stmts
}
