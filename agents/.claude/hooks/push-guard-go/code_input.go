package main

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Text that reaches a shell as code: a heredoc or here-string, a pipeline, a
// process substitution, or a string built by expansions. Everything here runs
// in the inference reading only, so it can only add denials.
//
// Two checks apply. The text the guard can work out is parsed and walked, with
// each unknown part kept as one unknown field. Where the final text cannot be
// worked out, or passes through a pipeline, the mention rule (decision Q3)
// denies when the literal text behind it mentions a push.

// unknownField stands for an unknown part of code the guard builds. After such
// code is parsed, markUnknownFields renames it to unknownMark, which no source
// can hold, so a command cannot use the name itself. evalPart reads the mark as
// one field of unknown text, also between single quotes.
const (
	unknownFieldName = "__push_guard_field"
	unknownField     = "${" + unknownFieldName + "}"
	unknownMark      = "\x00"
)

func markUnknownFields(file *syntax.File) {
	syntax.Walk(file, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.ParamExp:
			if x.Param != nil && x.Param.Value == unknownFieldName {
				x.Param.Value = unknownMark
			}
		case *syntax.SglQuoted:
			x.Value = strings.ReplaceAll(x.Value, unknownField, unknownMark)
		}
		return true
	})
}

// codeInput is the standard input of a command. It is worked out only when a
// shell reads it.
type codeInput struct {
	w      *walker            // the reading the nodes belong to
	stmts  []*syntax.Stmt     // statements whose output is read
	redirs []*syntax.Redirect // here-documents and other input redirects
	outer  *codeInput         // input that can be read as well
	read   *codeText
}

// codeText is what is known about text used as code.
type codeText struct {
	texts     []string // possible code, with unknownField for unknown parts
	mentions  bool     // the literal text behind it mentions a push
	uncertain bool     // the final text is not known, so a mention counts
}

func mentionsPush(text string) bool {
	if !strings.Contains(text, "ush") && !strings.ContainsAny(text, `'"\`) && !strings.Contains(text, "send-pack") {
		return false
	}
	text = strings.NewReplacer("\\\n", "", `\`, "", `'`, "", `"`, "").Replace(text)
	return strings.Contains(text, "push") || strings.Contains(text, "send-pack")
}

// code is the word as code text.
func (a value) code() string {
	switch {
	case a.known:
		return a.text
	case a.marked != "":
		return a.marked
	}
	return a.prefix + unknownField + a.suffix
}

// withInput returns the walker for a statement and everything inside it, whose
// standard input also includes in. Input that a redirect replaces stays in the
// reading: zsh reads a pipe and a redirect one after the other.
func (w *walker) withInput(in codeInput) *walker {
	child := *w
	in.w, in.outer = w, w.base.input
	child.base.input = &in
	return &child
}

func inputRedirects(redirs []*syntax.Redirect) []*syntax.Redirect {
	var in []*syntax.Redirect
	for _, r := range redirs {
		switch r.Op {
		case syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
			in = append(in, r)
		case syntax.RdrIn, syntax.RdrInOut:
			if wordProcSubst(r.Word) != nil {
				in = append(in, r)
			}
		}
	}
	return in
}

// wordProcSubst returns the process substitution a word consists of.
func wordProcSubst(word *syntax.Word) *syntax.ProcSubst {
	if word == nil || len(word.Parts) != 1 {
		return nil
	}
	p, _ := word.Parts[0].(*syntax.ProcSubst)
	return p
}

// redirectOnlyExec reports exec without a command, whose redirects apply to
// every later command.
func redirectOnlyExec(s *syntax.Stmt) bool {
	call, ok := s.Cmd.(*syntax.CallExpr)
	if !ok || len(s.Redirs) == 0 || len(call.Args) == 0 {
		return false
	}
	for i, word := range call.Args {
		v := evalWord(word)
		if !v.known || i == len(call.Args)-1 && v.text != "exec" || v.text != "exec" && v.text != "builtin" && v.text != "command" {
			return false
		}
	}
	return true
}

// execRedirects collects the input redirects of every redirect-only exec.
func execRedirects(file *syntax.File) []*syntax.Redirect {
	var redirs []*syntax.Redirect
	syntax.Walk(file, func(n syntax.Node) bool {
		if s, ok := n.(*syntax.Stmt); ok && redirectOnlyExec(s) {
			redirs = append(redirs, inputRedirects(s.Redirs)...)
		}
		return true
	})
	return redirs
}

// outputSubst walks >(...), which reads what its statement writes.
func (w *walker) outputSubst(x *syntax.ProcSubst) *finding {
	writers := w.file.Stmts
	if w.current != nil && !redirectOnlyExec(w.current) {
		writers = []*syntax.Stmt{w.current}
	}
	return w.withInput(codeInput{stmts: writers}).stmts(x.Stmts)
}

// inputCode reads the standard input as code for a shell.
func (w *walker) inputCode(d dialect, ctx gitContext) *finding {
	in := ctx.input
	// A shell started by this code reads the rest of the same text.
	ctx.input = nil
	ctx.shellText = true
	for ; in != nil; in = in.outer {
		if f := w.laterCode(in.content(), d, ctx); f != nil {
			return f
		}
	}
	return nil
}

// inputMentions reports a push mentioned anywhere in the standard input.
func (ctx gitContext) inputMentions() bool {
	for in := ctx.input; in != nil; in = in.outer {
		if in.content().mentions {
			return true
		}
	}
	return false
}

func (w *walker) checkCode(c *codeText, d dialect, ctx gitContext) *finding {
	if c.uncertain && c.mentions {
		return &finding{Rule: "code-mentions-push", Detail: "text that mentions a push reaches a shell as code"}
	}
	ctx.generated = true
	w.inspection.inherited = w.inspection.inherited || w.inference && c.uncertain
	for _, text := range c.texts {
		if f := w.inspection.parseAndWalk(text, d, false, w.depth+1, w.childContext(ctx)); f != nil {
			return f
		}
		// The unknown parts can also be empty, as in "then$x".
		if known := strings.ReplaceAll(text, unknownField, ""); known != text {
			if f := w.inspection.parseAndWalk(known, d, false, w.depth+1, w.childContext(ctx)); f != nil {
				return f
			}
		}
	}
	return nil
}

// content works the input out once.
func (in *codeInput) content() *codeText {
	if in.read != nil {
		return in.read
	}
	c := &codeText{}
	in.read = c
	if len(in.stmts) > 0 {
		c.uncertain = true
		c.mentions = in.w.mentions(stmtNodes(in.stmts)...)
		c.texts = in.w.printedCode(stmtNodes(in.stmts))
	}
	for _, r := range in.redirs {
		if x := wordProcSubst(r.Word); x != nil && !isHeredoc(r) {
			sub := (&codeInput{w: in.w, stmts: x.Stmts}).content()
			c.texts = append(c.texts, sub.texts...)
			c.mentions = c.mentions || sub.mentions
			c.uncertain = true
			continue
		}
		texts := in.w.redirectText(r)
		c.texts = append(append(c.texts, texts...), in.w.substTexts(r)...)
		if slices.ContainsFunc(texts, func(s string) bool { return strings.Contains(s, unknownField) }) {
			c.uncertain = true
		}
		c.mentions = c.mentions || in.w.mentions(r)
	}
	return c
}

func stmtNodes(stmts []*syntax.Stmt) []syntax.Node {
	nodes := make([]syntax.Node, len(stmts))
	for i, s := range stmts {
		nodes[i] = s
	}
	return nodes
}

// redirectText is the text a heredoc or here-string supplies, one string per
// combination of known values.
func (w *walker) redirectText(r *syntax.Redirect) []string {
	if r.Op == syntax.WordHdoc {
		return w.partsText(r.Word.Parts, func(p syntax.WordPart) ([][]fieldPart, bool) {
			return w.fieldParts([]syntax.WordPart{p}, true)
		}, false)
	}
	if !isHeredoc(r) || r.Hdoc == nil {
		return nil
	}
	return w.partsText(r.Hdoc.Parts, func(p syntax.WordPart) ([][]fieldPart, bool) {
		return w.fieldParts([]syntax.WordPart{p}, true)
	}, true)
}

func (w *walker) partsText(parts []syntax.WordPart, fields func(syntax.WordPart) ([][]fieldPart, bool), heredoc bool) []string {
	texts := [][]byte{nil}
	for _, part := range parts {
		alts := []string{unknownField}
		if lit, ok := part.(*syntax.Lit); ok {
			s := lit.Value
			if heredoc {
				if strings.ContainsRune(s, '\\') {
					s = unescapeHeredoc(s)
				}
			} else {
				s, _, _ = unescapeUnquoted(s)
			}
			alts = []string{s}
		} else if rows, ok := fields(part); ok {
			alts = alts[:0]
			for _, row := range rows {
				var b strings.Builder
				for _, p := range row {
					if p.broken {
						b.WriteByte(' ')
					}
					b.WriteString(p.value.code())
				}
				if s := b.String(); !slices.Contains(alts, s) {
					alts = append(alts, s)
				}
			}
		}
		if len(texts)*len(alts) > maxFieldChoices {
			alts = []string{unknownField}
		}
		if len(alts) == 1 {
			// In place: a here-document can have very many parts.
			for i := range texts {
				texts[i] = append(texts[i], alts[0]...)
			}
			continue
		}
		next := make([][]byte, 0, len(texts)*len(alts))
		for _, t := range texts {
			for _, a := range alts {
				next = append(next, slices.Concat(t, []byte(a)))
			}
		}
		texts = next
	}
	result := make([]string, len(texts))
	for i, t := range texts {
		result[i] = string(t)
	}
	return result
}

// substTexts is what the command substitutions in a node can print, also those
// in the values of the variables it uses.
func (w *walker) substTexts(root syntax.Node) []string {
	var texts []string
	seen := map[string]bool{}
	var look func(syntax.Node)
	look = func(root syntax.Node) {
		syntax.Walk(root, func(n syntax.Node) bool {
			switch x := n.(type) {
			case *syntax.CmdSubst:
				texts = append(texts, w.printedCode(stmtNodes(x.Stmts))...)
				return false
			case *syntax.ParamExp:
				if x.Param != nil && !seen[x.Param.Value] {
					seen[x.Param.Value] = true
					for _, value := range w.assignments(x.Param.Value) {
						look(value)
					}
				}
			}
			return true
		})
	}
	look(root)
	return texts
}

func unescapeHeredoc(s string) string {
	return strings.NewReplacer("\\$", "$", "\\`", "`", "\\\\", "\\", "\\\n", "").Replace(s)
}

// printedCode is what the nodes can print. What a trap prints is collected in a
// second reading with bounds of its own, so it cannot push out other texts.
func (w *walker) printedCode(nodes []syntax.Node) []string {
	traps := false
	plain := *w
	plain.readTraps, plain.sawTrap = false, &traps
	texts := plain.printedTexts(nodes)
	if !traps {
		return texts
	}
	more := *w
	more.readTraps, more.sawTrap = true, nil
	seen := set(texts...)
	for _, text := range more.printedTexts(nodes) {
		if !seen[text] {
			seen[text] = true
			texts = append(texts, text)
		}
	}
	return texts
}

// printedTexts collects the texts the nodes can print: each echo, printf and
// here-document on its own, and all of them in order.
func (w *walker) printedTexts(nodes []syntax.Node) []string {
	var texts []string
	all := []string{""}
	pieces := 0
	reads := false // a shell can run what an earlier command prints
	add := func(alts []string) {
		if len(alts) == 0 {
			return
		}
		pieces++
		for _, s := range alts {
			if len(texts) < maxBraceFields && !slices.Contains(texts, s) {
				texts = append(texts, s)
			}
		}
		if len(all)*len(alts) > maxFieldChoices {
			alts = alts[:1]
		}
		if len(all[0]) > maxFieldBytes {
			return
		}
		next := make([]string, 0, len(all)*len(alts))
		for _, a := range all {
			for _, s := range alts {
				next = append(next, a+s)
			}
		}
		all = next
	}
	w.visitRun(nodes, func(n syntax.Node) {
		switch x := n.(type) {
		case *syntax.Redirect:
			if isHeredoc(x) || x.Op == syntax.WordHdoc {
				add(w.redirectText(x))
			}
		case *syntax.CallExpr:
			var alts []string
			for _, args := range w.expandWords(x.Args) {
				var passed []string
				if w.runsCode(args) {
					reads = true
					// The code can print its own arguments, too.
					var code []string
					for _, a := range args {
						code = append(code, a.code())
					}
					// Empty first: the code may print nothing of its own.
					passed = append([]string{""}, w.printedByCode(code)...)
					texts = append(texts, code...)
				}
				for _, s := range append(printedBy(args), passed...) {
					if !slices.Contains(alts, s) {
						alts = append(alts, s)
					}
				}
			}
			add(alts)
		}
	})
	if pieces > 1 {
		texts = append(texts, all...)
	}
	if reads {
		texts = append(texts, w.printedByCode(texts)...)
	}
	return texts
}

// visitRun visits the nodes and the bodies of the functions they call. Other
// function bodies are left out, since defining one prints nothing.
func (w *walker) visitRun(nodes []syntax.Node, visit func(syntax.Node)) {
	seen := map[*syntax.FuncDecl]bool{}
	var walk func(syntax.Node)
	walk = func(root syntax.Node) {
		syntax.Walk(root, func(n syntax.Node) bool {
			if n == nil {
				return true
			}
			if decl, ok := n.(*syntax.FuncDecl); ok && (decl.Name != nil || len(decl.Names) > 0) {
				return false
			}
			visit(n)
			call, ok := n.(*syntax.CallExpr)
			if !ok || w.functions == nil {
				return true
			}
			for _, word := range call.Args {
				for _, decl := range w.functions.byName[evalWord(word).text] {
					if !seen[decl] {
						seen[decl] = true
						walk(decl.Body)
					}
				}
			}
			return true
		})
	}
	for _, n := range nodes {
		walk(n)
	}
}

var printers = set("echo", "print", "printf")
var octalEscape = regexp.MustCompile(`\\0([0-7]{1,3})`)

// printedByCode is what the given pieces of code print.
func (w *walker) printedByCode(code []string) []string {
	if w.printDepth >= maxPrintDepth {
		return nil
	}
	child := *w
	child.printDepth++
	var texts []string
	for _, src := range code {
		if !strings.ContainsAny(src, " \t\n") {
			continue
		}
		stmts := stmtsBeforeError(src, w.dialect)
		markUnknownFields(&syntax.File{Stmts: stmts})
		texts = append(texts, child.printedTexts(stmtNodes(stmts))...)
	}
	return texts
}

// maxPrintDepth bounds code that prints code that prints code.
const maxPrintDepth = 3

func (w *walker) runsCode(args []value) bool {
	return slices.ContainsFunc(args, func(a value) bool {
		if a.known && a.text == "trap" {
			if w.sawTrap != nil {
				*w.sawTrap = true
			}
			return w.readTraps
		}
		_, shell := shells[programName(a.text)]
		return a.known && (shell || a.text == "eval")
	})
}

// printedBy is what an echo, printf or print call prints, one string for each
// way its shell can read the escapes.
func printedBy(args []value) []string {
	// Any wrapper can come first, as in timeout 5 echo.
	at := slices.IndexFunc(args, func(a value) bool { return a.known && printers[programName(a.text)] })
	if at < 0 || at == len(args)-1 {
		return nil
	}
	args = args[at:]
	prog, args := programName(args[0].text), args[1:]
	switch prog {
	case "echo", "print":
		sep, end := " ", "\n"
		for len(args) > 0 && args[0].known && len(args[0].text) > 1 && args[0].text[0] == '-' {
			option := args[0].text
			if prog == "echo" && strings.Trim(option[1:], "neE") != "" {
				break
			}
			if strings.ContainsRune(option, 'n') {
				end = ""
			}
			if strings.ContainsRune(option, 'l') {
				sep = "\n"
			}
			args = args[1:]
			if option == "--" {
				break
			}
		}
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = a.code()
		}
		text := strings.Join(parts, sep) + end
		if strings.ContainsRune(text, '\\') {
			return []string{text, decodeANSIC(octalEscape.ReplaceAllString(text, `\$1`))}
		}
		return []string{text}
	case "printf":
		if args[0].known && args[0].text == "--" {
			args = args[1:]
		}
		if len(args) == 0 || args[0].known && strings.HasPrefix(args[0].text, "-v") {
			return nil
		}
		return []string{printfText(decodeANSIC(args[0].code()), args[1:])}
	}
	return nil
}

// printfText formats args as printf does, repeating the format while arguments
// remain. Widths only add blanks, so they are ignored.
func printfText(format string, args []value) string {
	var b strings.Builder
	for {
		used := false
		for i := 0; i < len(format); i++ {
			if format[i] != '%' || i+1 == len(format) {
				b.WriteByte(format[i])
				continue
			}
			j := i + 1 + len(format[i+1:]) - len(strings.TrimLeft(format[i+1:], "-+ #0123456789.*"))
			spec := format[i+1 : j]
			i = j
			if j == len(format) {
				break
			}
			if format[j] == '%' {
				b.WriteByte('%')
				continue
			}
			for range strings.Count(spec, "*") {
				if len(args) > 0 {
					args, used = args[1:], true
				}
			}
			if len(args) == 0 {
				continue
			}
			text := args[0].code()
			known := args[0].known
			args, used = args[1:], true
			if format[j] == 'b' {
				text = decodeANSIC(octalEscape.ReplaceAllString(text, `\$1`))
			}
			_, precision, cut := strings.Cut(spec, ".")
			if format[j] == 'c' {
				precision, cut = "1", true
			}
			if n, err := strconv.Atoi(precision); cut && known && (err == nil || precision == "") && n < len(text) {
				text = text[:n]
			}
			b.WriteString(text)
		}
		if !used || len(args) == 0 || b.Len() > maxFieldBytes {
			return b.String()
		}
	}
}

func (w *walker) wordMentions(word *syntax.Word) bool {
	return word != nil && w.mentions(word)
}

// mentions reports a push in the literal text of the nodes, of the functions
// they call and of the values assigned to the variables they use. A variable
// written in a way the guard does not follow, such as read, can hold any text
// of the command.
func (w *walker) mentions(nodes ...syntax.Node) bool {
	found := false
	seen := map[string]bool{}
	everything := false
	var look func([]syntax.Node)
	var use func(string)
	use = func(name string) {
		if seen[name] {
			return
		}
		seen[name] = true
		for _, v := range w.constants[name] {
			// An expansion can change the case, as in ${x,,}.
			found = found || mentionsPush(strings.ToLower(v))
			// The value can name another variable: ${!x} or a nameref.
			if _, known := w.constants[v]; known && v != "" {
				use(v)
			}
		}
		if assigned := w.assignments(name); !found && len(assigned) > 0 {
			look(assigned)
		}
	}
	look = func(nodes []syntax.Node) {
		w.visitRun(nodes, func(n syntax.Node) {
			if found {
				return
			}
			switch x := n.(type) {
			case *syntax.Word:
				found = mentionsPush(evalWord(x).text)
			case *syntax.Redirect:
				if isHeredoc(x) && x.Hdoc != nil {
					found = mentionsPush(evalWord(x.Hdoc).text)
				}
			case *syntax.Comment:
				return
			case *syntax.ParamExp:
				if x.Param == nil || seen[x.Param.Value] {
					return
				}
				name := x.Param.Value
				use(name)
				if paramIsPositional(x) {
					for _, v := range slices.Concat(w.positionals, w.aliasArgs) {
						found = found || mentionsPush(v.text)
					}
					_, changed := w.constants["@"]
					everything = everything || changed || w.functions != nil && w.positionals == nil
				} else if _, written := w.constants[name]; written && len(w.assignments(name)) == 0 && w.constants[name] == nil {
					everything = true
				}
			}
		})
	}
	look(nodes)
	if !found && everything {
		// The values can come from any text, function bodies included.
		syntax.Walk(w.file, func(n syntax.Node) bool {
			if word, ok := n.(*syntax.Word); ok && !found {
				found = mentionsPush(evalWord(word).text)
			}
			return !found
		})
	}
	return found
}

// assignments returns the assignments and loops that give a variable a value.
// The first call indexes the whole file.
func (w *walker) assignments(name string) []syntax.Node {
	if w.assigned == nil {
		return nil
	}
	if *w.assigned == nil {
		index := map[string][]syntax.Node{}
		syntax.Walk(w.file, func(n syntax.Node) bool {
			switch x := n.(type) {
			case *syntax.Assign:
				if x.Name == nil || x.Naked {
					break
				}
				if x.Value != nil {
					index[x.Name.Value] = append(index[x.Name.Value], x.Value)
				}
				if x.Array != nil {
					index[x.Name.Value] = append(index[x.Name.Value], x.Array)
				}
			case *syntax.WordIter:
				if x.Name == nil {
					break
				}
				for _, item := range x.Items {
					index[x.Name.Value] = append(index[x.Name.Value], item)
				}
			}
			return true
		})
		*w.assigned = index
	}
	return (*w.assigned)[name]
}

// possibleShell reads an unknown command word that can name a shell.
func (w *walker) possibleShell(a value, args []value, redirs []*syntax.Redirect, ctx gitContext) *finding {
	if a.word != nil {
		if p, _ := wholeParameter(a.word); p != nil && p.Param != nil && (p.Param.Value == "SHELL" || p.Param.Value == "BASH") {
			return first(w.shell(bash, args, redirs, ctx, false), w.shell(zsh, args, redirs, ctx, false))
		}
	}
	if a.word != nil && ctx.input != nil {
		if d, ok := shellInWord(a.word); ok {
			if f := w.shell(d, args, redirs, ctx, false); f != nil {
				return f
			}
		}
		// A command read from the input, as in while read x; do $x; done.
		if p, _ := wholeParameter(a.word); p != nil && p.Param != nil && a.multi {
			if known, written := w.constants[p.Param.Value]; written && len(known) == 0 && ctx.inputMentions() {
				return &finding{Rule: "code-mentions-push", Detail: "a command from input that mentions a push"}
			}
		}
	}
	if a.text == "" {
		return nil
	}
	for _, name := range [...]string{"bash", "sh", "zsh", "dash", "ksh"} {
		if a.couldName(name) {
			return w.shell(shells[name], args, redirs, ctx, false)
		}
	}
	return nil
}

// shellInWord finds a shell's name in a word such as $(command -v sh).
func shellInWord(word *syntax.Word) (d dialect, found bool) {
	syntax.Walk(word, func(n syntax.Node) bool {
		if part, ok := n.(*syntax.Word); ok && !found {
			if v := evalWord(part); v.known {
				d, found = shells[programName(v.text)]
			}
		}
		return !found
	})
	return d, found
}
