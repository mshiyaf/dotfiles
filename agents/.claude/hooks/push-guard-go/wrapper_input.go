package main

import (
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

func isPipe(cmd *syntax.BinaryCmd) bool {
	return cmd.Op == syntax.Pipe || cmd.Op == syntax.PipeAll
}

// pipelineOutput recognizes simple literal producers. Everything else,
// including output that might be redirected, leaves the input unknown.
func pipelineOutput(stmt *syntax.Stmt) value {
	if len(stmt.Redirs) > 0 {
		return value{}
	}
	if cmd, ok := stmt.Cmd.(*syntax.BinaryCmd); ok && isPipe(cmd) {
		return pipelineOutput(cmd.Y)
	}
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 {
		return value{}
	}
	parts := make([]string, 0, len(call.Args))
	for _, word := range call.Args {
		v := evalWord(word)
		if !v.known {
			return value{}
		}
		parts = append(parts, v.text)
	}
	switch parts[0] {
	case "echo":
		args := parts[1:]
		if strings.Contains(strings.Join(args, ""), "\\") ||
			len(args) > 0 && (args[0] == "-n" || args[0] == "-e" || args[0] == "-E") {
			return value{}
		}
		return knownValue(strings.Join(args, " ") + "\n")
	case "printf":
		if len(parts) < 2 {
			return value{}
		}
		switch format := parts[1]; format {
		case "%s":
			return knownValue(strings.Join(parts[2:], ""))
		case `%s\n`:
			return knownValue(strings.Join(parts[2:], "\n") + "\n")
		default:
			if !strings.ContainsAny(strings.ReplaceAll(format, `\n`, ""), "%\\") &&
				!strings.HasPrefix(format, "-") {
				return knownValue(strings.ReplaceAll(format, `\n`, "\n"))
			}
		}
	}
	return value{}
}

var xargsInputOptions = set(
	"a", "d", "E", "L", "n", "s", "arg-file", "delimiter", "eof", "max-lines", "max-args", "max-chars",
)
var parallelInputOptions = set(
	"a", "C", "d", "E", "I", "J", "arg-file", "argfile", "delimiter", "col-sep", "colsep",
)
var parallelOwnStrings = set("I", "C", "J", "N", "n", "L", "W", "d", "rpl", "replace", "delimiter", "col-sep", "colsep",
	"header", "max-args", "max-replace-args", "profile", "arg-sep", "argsep", "arg-file-sep", "argfilesep")
var parallelInputs = set(":::", ":::+", "::::", "::::+")

func unknownInput() value { return value{multi: true, array: true} }

// parallelJobs reads the input lines and arguments that parallel, without a
// template, runs as commands. args starts at the first input marker.
func (w *walker) parallelJobs(args []value, ctx gitContext) *finding {
	// The user's shell runs the jobs.
	if f := first(w.inputCode(bash, ctx), w.inputCode(zsh, ctx)); f != nil {
		return f
	}
	choices := [][]value{nil}
	for len(args) > 0 {
		n := parallelInputStart(args[1:]) + 1
		var group [][]value
		for _, item := range args[1:n] {
			if x := wordProcSubst(item.word); x != nil {
				if f := w.substCode(x, bash, ctx); f != nil {
					return f
				}
			}
			group = append(group, []value{item})
		}
		if len(group) == 0 || len(choices)*len(group) > maxFieldChoices {
			group = [][]value{{unknownInput()}}
		}
		if len(choices)*len(group) > maxFieldChoices {
			return &finding{Rule: "word-limit", Detail: "too many parallel jobs"}
		}
		choices = joinFields(choices, group)
		args = args[n:]
	}
	for _, job := range choices {
		if len(job) > 0 {
			c := w.joinedCode(job)
			if f := first(w.laterCode(c, bash, ctx), w.laterCode(c, zsh, ctx)); f != nil {
				return f
			}
		}
	}
	return nil
}

func (w *walker) xargs(child []value, invocation wrapperInvocation, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if len(child) == 0 {
		return nil // The default executable is echo.
	}
	if w.inference {
		for _, file := range invocation.argFiles {
			_, ctx = w.fileLines(file, ctx)
		}
	}
	args := append([]value(nil), child...)
	if replacement := invocation.replace; replacement != nil {
		for i, arg := range args {
			if !replacement.known || !arg.known || strings.Contains(arg.text, replacement.text) {
				args[i] = unknownInput()
			}
		}
	} else if !invocation.inputUnknown && w.stdin.known && !strings.ContainsAny(w.stdin.text, "\x00\r\v\f'\"\\") {
		for _, field := range strings.FieldsFunc(w.stdin.text, func(r rune) bool {
			return r == ' ' || r == '\t' || r == '\n'
		}) {
			args = append(args, knownValue(field))
		}
	} else {
		args = append(args, unknownInput())
	}
	if f := w.callWithContext(args, redirs, ctx, depth+1); f != nil || !w.inference {
		return f
	}
	if named, ok := withReplacement(child, invocation.replace); ok {
		if f := w.callWithContext(named, redirs, ctx, depth+1); f != nil {
			return f
		}
	}
	return w.apart(func(w *walker) *finding { return w.xargsLines(child, invocation, redirs, ctx, depth) })
}

// withReplacement keeps the text around xargs' replacement string and around the
// other unknown parts, as in xargs -I{} sh -c "git -C $x log {}".
func withReplacement(child []value, replacement *value) (named []value, found bool) {
	if replacement == nil || !replacement.known || replacement.text == "" {
		return nil, false
	}
	named = slices.Clone(child)
	for i, a := range named {
		code := a.code()
		if a.known && !strings.Contains(code, replacement.text) || a.multi || a.word == nil {
			continue
		}
		code = strings.ReplaceAll(code, replacement.text, unknownField)
		named[i] = printedValue(code)
		named[i].multi, named[i].word = false, a.word
		found = true
	}
	return named, found
}

// xargsLines reads the command once for each line of the known input texts.
func (w *walker) xargsLines(child []value, invocation wrapperInvocation, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	seen := map[string]bool{}
	for in := ctx.input; in != nil; in = in.outer {
		for _, text := range in.content().texts {
			if !strings.Contains(strings.TrimSpace(text), "\n") {
				continue // One line, which the whole input covers.
			}
			for line := range strings.SplitSeq(text, "\n") {
				line = strings.TrimSpace(line)
				if line == "" || seen[line] || strings.Contains(line, unknownField) {
					continue
				}
				if len(seen) == maxFieldChoices {
					if ctx.inputMentions() {
						return &finding{Rule: "code-mentions-push", Detail: "xargs reads too many lines, and they mention a push"}
					}
					return nil
				}
				seen[line] = true
				args := slices.Clone(child)
				if replacement := invocation.replace; replacement == nil || !replacement.known || replacement.text == "" {
					args = append(args, knownValue(line))
				} else {
					for i, a := range args {
						if a.known {
							args[i] = knownValue(strings.ReplaceAll(a.text, replacement.text, line))
						}
					}
				}
				if f := w.callWithContext(args, redirs, ctx, depth+1); f != nil {
					return f
				}
			}
		}
	}
	return nil
}

func (w *walker) parallel(args []value, invocation wrapperInvocation, ctx gitContext) *finding {
	// Jobs may run in another directory or on another host.
	ctx.shellChanged = true
	end := parallelInputStart(args)
	template, inputs := args[:end], args[end:]
	if lines, ok := inputLines(inputs); ok && w.inference {
		if f := w.parallel(append(slices.Clone(template), lines...), invocation, ctx); f != nil {
			return f
		}
	}
	if w.inference && !invocation.filesRead {
		if f := w.parallelFiles(template, inputs, invocation, ctx); f != nil {
			return f
		}
	}
	if len(template) == 0 {
		if w.inference {
			return w.parallelJobs(args, ctx)
		}
		return nil
	}
	choices := [][]value{nil}
	if invocation.inputUnknown {
		choices = [][]value{{unknownInput()}}
	} else if len(inputs) == 0 {
		if !w.stdin.known {
			choices = [][]value{{unknownInput()}}
		} else {
			for line := range strings.SplitSeq(strings.TrimSuffix(w.stdin.text, "\n"), "\n") {
				if len(choices) == maxFieldChoices {
					choices = [][]value{{unknownInput()}}
					break
				}
				choices = append(choices, []value{knownValue(line)})
			}
		}
	} else {
		for len(inputs) > 0 {
			n := parallelInputStart(inputs[1:]) + 1
			group := [][]value{{unknownInput()}}
			if !strings.HasPrefix(inputs[0].text, "::::") && n > 1 && n <= maxFieldChoices {
				group = group[:0]
				for _, item := range inputs[1:n] {
					group = append(group, []value{item})
				}
			}
			if len(choices)*len(group) > maxFieldChoices {
				choices = [][]value{{unknownInput()}}
				break
			}
			choices = joinFields(choices, group)
			inputs = inputs[n:]
		}
	}
	for _, job := range choices {
		if f := w.wrapperCodeWithArgs(template, job, ctx); f != nil {
			return f
		}
	}
	if w.inference {
		return w.replacedJobs(template, choices, ctx)
	}
	return nil
}

// parallelFiles reads parallel with the lines of its argument files, or of its
// input, as arguments after :::.
func (w *walker) parallelFiles(template, inputs []value, invocation wrapperInvocation, ctx gitContext) *finding {
	var sources []value
	for _, file := range invocation.argFiles {
		sources = append(sources, knownValue("::::"), file)
	}
	sources = append(sources, inputs...)
	if len(sources) == 0 {
		sources = []value{knownValue("::::"), knownValue("-")}
	}
	args := slices.Clone(template)
	var marker value
	files, read := false, false
	for _, v := range sources {
		if v.known && parallelInputs[v.text] {
			files = strings.HasPrefix(v.text, "::::")
			marker = v
			if files {
				marker = knownValue(strings.TrimPrefix(v.text, ":"))
			} else {
				args = append(args, marker)
			}
			continue
		}
		if !files {
			args = append(args, v)
			continue
		}
		// Each file is a source of its own.
		lines, with := w.fileLines(v, ctx)
		subst := with.input != ctx.input
		ctx = with
		read = read || subst || len(lines) > 0
		args = append(append(args, marker), lines...)
		if subst || len(lines) == 0 {
			// The file can hold more than what the guard sees.
			args = append(args, unknownInput())
		}
	}
	if !read {
		return nil
	}
	invocation.argFiles, invocation.inputUnknown, invocation.filesRead = nil, false, true
	return w.parallel(args, invocation, ctx)
}

// fileLines returns the lines of an argument file that is text of this command:
// a process substitution, or the input. The context returned has the text of
// the file as input too, for the mention rule.
func (w *walker) fileLines(file value, ctx gitContext) ([]value, gitContext) {
	var texts []string
	if file.word != nil {
		for _, part := range file.word.Parts {
			if x, ok := part.(*syntax.ProcSubst); ok {
				in := &codeInput{w: w, stmts: x.Stmts, outer: ctx.input}
				ctx.input = in
				texts = append(texts, in.content().texts...)
			}
		}
	}
	if file.known && (file.text == "-" || descriptorPath(file.text)) {
		for in := ctx.input; in != nil; in = in.outer {
			texts = append(texts, in.content().texts...)
		}
	}
	var lines []value
	seen := map[string]bool{}
	for _, text := range texts {
		for line := range strings.SplitSeq(text, "\n") {
			if strings.TrimSpace(line) != "" && !seen[line] {
				seen[line] = true
				lines = append(lines, printedValue(line))
			}
		}
	}
	return lines, ctx
}

// replacedJob puts a job's arguments in the place of parallel's replacement
// strings, as they are or quoted. ok is false when the template has none.
func replacedJob(template string, job []string, quoted bool) (text string, ok bool) {
	text = parallelReplacement.ReplaceAllStringFunc(template, func(s string) string {
		ok = true
		m := parallelReplacement.FindStringSubmatch(s)
		arg := strings.Join(job, " ")
		if n, err := strconv.Atoi(m[1]); err == nil {
			if n < 1 || n > len(job) {
				return ""
			}
			arg = job[n-1]
		}
		switch m[2] {
		case "/", "/.":
			arg = arg[strings.LastIndexByte(arg, '/')+1:]
		case "//":
			arg = path.Dir(arg)
		}
		if strings.HasSuffix(m[2], ".") {
			arg = strings.TrimSuffix(arg, path.Ext(arg))
		}
		if quoted && !strings.Contains(arg, unknownField) {
			arg = "'" + strings.ReplaceAll(arg, "'", `'\''`) + "'"
		}
		return arg
	})
	return text, ok
}

var parallelReplacement = regexp.MustCompile(`\{(\d*)(\.|/|//|/\.)?\}`)

// inputLines splits the known values after ::: at line ends, because parallel
// makes each line a job of its own.
func inputLines(inputs []value) (lines []value, split bool) {
	for _, v := range inputs {
		if !v.known || !strings.Contains(v.text, "\n") {
			lines = append(lines, v)
			continue
		}
		split = true
		for line := range strings.SplitSeq(v.text, "\n") {
			lines = append(lines, knownValue(line))
		}
	}
	return lines, split
}

// replacedJobs reads the template with each job in its replacement strings, or
// after it when it has none.
func (w *walker) replacedJobs(template []value, jobs [][]value, ctx gitContext) *finding {
	c := w.joinedCode(template)
	for _, job := range jobs {
		words := make([]string, len(job))
		uncertain := c.uncertain
		for i, v := range job {
			words[i] = v.code()
			uncertain = uncertain || !v.known
		}
		for _, quoted := range []bool{false, true} {
			if quoted && len(job) == 0 {
				continue
			}
			text, ok := replacedJob(c.texts[0], words, quoted)
			if !ok {
				all, _ := replacedJob("{}", words, quoted)
				text = c.texts[0] + " " + all
			}
			code := &codeText{texts: []string{text}, uncertain: uncertain, mentions: c.mentions}
			if strings.HasPrefix(c.texts[0], "{") {
				// The input supplies the command itself.
				code.mentions = code.mentions || ctx.inputMentions() ||
					slices.ContainsFunc(job, func(v value) bool { return mentionsPush(v.text) || w.wordMentions(v.word) })
			}
			if f := first(w.laterCode(code, bash, ctx), w.laterCode(code, zsh, ctx)); f != nil {
				return f
			}
		}
	}
	return nil
}

// xargsDelimiter reads xargs with -d as an option that takes a value.
func (w *walker) xargsDelimiter(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	wr := wrappers["xargs"]
	wr.short += "d"
	invocation, f := wrapperCommand("xargs", wr, args)
	if f != nil {
		return f
	}
	return w.xargs(args[invocation.pos:], invocation, redirs, ctx, depth)
}

func parallelInputStart(args []value) int {
	for i, arg := range args {
		if arg.known && parallelInputs[arg.text] {
			return i
		}
	}
	return len(args)
}
