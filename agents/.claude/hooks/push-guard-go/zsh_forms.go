package main

import (
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// zsh forms that run code or build a command in ways the older readings do not
// follow (docs/push-guard-parser.md, "Phase 3c status"). They are read in a walk
// of their own, after the older ones have found nothing, so they can only add
// denials.

// formState is what that walk knows about one parsed text.
type formState struct {
	globValues bool            // the values of variables can be patterns
	written    map[string]bool // variables that builtins fill with text of the command
	dropped    bool            // the expansion being read left out a known value
	anyWritten bool            // a builtin fills a variable whose name is not known
}

var namesGlobSubst = regexp.MustCompile(`(?i)glob_?subst`)

func (w *walker) collectForms(src string) *formState {
	if w.dialect == zsh {
		attachModifiers(w.file)
	}
	forms := &formState{globValues: namesGlobSubst.MatchString(src)}
	forms.written, forms.anyWritten = w.writtenVars()
	// Such a builtin can run after any literal assignment of the name.
	for name := range forms.written {
		delete(w.arrayLiterals, name)
		if _, ok := w.constants[name]; ok {
			w.constants[name] = nil
		}
	}
	return forms
}

// writtenVars finds the variables that builtins fill with words, such as
// read -A, set -A, print -v, zstyle -a and printf -v. Their values can
// supply a command, as arrays do.
//
// A destination such as "$n" is read through the values the guard knows. When
// it cannot be known, any variable can be written: anyWritten is true.
func (w *walker) writtenVars() (written map[string]bool, anyWritten bool) {
	written = map[string]bool{}
	file, d := w.file, w.dialect
	syntax.Walk(file, func(node syntax.Node) bool {
		call, ok := node.(*syntax.CallExpr)
		if !ok {
			return true
		}
		name, words, unknown := shellBuiltin(call.Args)
		if unknown {
			return true
		}
		args := make([]value, len(words))
		for i, word := range words {
			args[i] = evalWord(word)
		}
		mark := func(i int) {
			if i >= len(args) {
				return
			}
			texts := []string{args[i].text}
			if !args[i].known {
				texts = w.wordCode(words[i]).texts
			}
			for _, text := range texts {
				if strings.Contains(text, unknownField) {
					anyWritten = true
					continue
				}
				target, _, _ := strings.Cut(text, "?")
				target, _, _ = strings.Cut(target, "[")
				if syntax.ValidName(target) {
					written[target] = true
				}
			}
		}
		// option finds the first option cluster that holds one of letters,
		// before the operands, and returns the index of the word after it.
		option := func(letters string) int {
			for i, a := range args {
				if !a.known || !strings.HasPrefix(a.text, "-") && !strings.HasPrefix(a.text, "+") || a.text == "-" || a.text == "--" {
					return -1
				}
				if strings.ContainsAny(a.text[1:], letters) {
					return i + 1
				}
			}
			return -1
		}
		switch {
		case name == "printf":
			if i := option("v"); i > 0 {
				mark(i)
			}
		case d != zsh:
		case name == "print":
			if i := option("v"); i > 0 {
				mark(i)
			}
		case name == "read":
			if i := option("Aa"); i > 0 {
				// The names follow the options.
				for j := i - 1; j < len(args); j++ {
					if !strings.HasPrefix(args[j].text, "-") {
						mark(j)
					}
				}
			}
		case name == "set":
			if len(args) > 1 && (args[0].text == "-A" || args[0].text == "+A") {
				mark(1)
			}
		case name == "zstyle":
			if len(args) > 0 && len(args[0].text) == 2 && strings.Contains("-a-s-b-g-m-e", args[0].text) {
				if args[0].text == "-g" {
					mark(1)
				} else {
					mark(3)
				}
			}
		case name == "zparseopts":
			for i, a := range args {
				if a.text == "-a" || a.text == "-A" {
					mark(i + 1)
				}
			}
		}
		return true
	})
	return written, anyWritten
}

// qualifierCode checks the code in the glob qualifiers of a zsh pattern, such
// as *(e:'code':), and the command that *(+name) runs.
func (w *walker) qualifierCode(p syntax.WordPart) *finding {
	lit, ok := p.(*syntax.Lit)
	if w.forms == nil || w.dialect != zsh || !ok || !isGlobGroup(lit) {
		return nil
	}
	return w.qualifierText(lit.Value[1 : len(lit.Value)-1])
}

func (w *walker) qualifierText(raw string) *finding {
	if !strings.ContainsAny(raw, "e+") {
		return nil
	}
	doc, ok := unquotedDocument(raw)
	if !ok {
		if mentionsPush(raw) {
			return &finding{Rule: "parse-error", Detail: "could not parse the qualifiers of a pattern that mentions a push"}
		}
		return nil
	}
	texts := w.partsText(doc.Parts, func(p syntax.WordPart) ([][]fieldPart, bool) {
		return w.fieldParts([]syntax.WordPart{p}, true)
	}, true)
	for _, text := range texts {
		if f := w.runQualifiers(text, doc); f != nil {
			return f
		}
	}
	return nil
}

// runQualifiers checks the code in a list of qualifiers whose quotes are gone.
func (w *walker) runQualifiers(text string, source syntax.Node) *finding {
	for _, code := range qualifierCodes(text) {
		c := &codeText{texts: []string{code}, uncertain: strings.Contains(code, unknownField)}
		c.mentions = c.uncertain && w.mentions(source)
		if f := w.laterCode(c, zsh, w.base); f != nil {
			return f
		}
	}
	return nil
}

// unquotedDocument removes the quotes of a shell text and parses its expansions.
func unquotedDocument(raw string) (*syntax.Word, bool) {
	literal := strings.NewReplacer(`\`, `\\`, `$`, `\$`, "`", "\\`")
	var b strings.Builder
	quoted := false
	for i := 0; i < len(raw); i++ {
		switch c := raw[i]; {
		case c == '\\' && i+1 < len(raw):
			i++
			if quoted && !strings.ContainsRune("$`\"\\\n", rune(raw[i])) {
				b.WriteString(`\\`)
			}
			b.WriteString(literal.Replace(raw[i : i+1]))
		case c == '"':
			quoted = !quoted
		case c == '\'' && !quoted:
			end := closingQuote(raw, i)
			if end < 0 {
				return nil, false
			}
			text := raw[i+1 : end]
			if i > 0 && raw[i-1] == '$' {
				text = decodeANSIC(text)
				kept := strings.TrimSuffix(b.String(), "$")
				b.Reset()
				b.WriteString(kept)
			}
			b.WriteString(literal.Replace(text))
			i = end
		case (c == '$' && i+1 < len(raw) && (raw[i+1] == '(' || raw[i+1] == '{')):
			end := closingBracket(raw, i+1)
			if end < 0 {
				return nil, false
			}
			b.WriteString(raw[i : end+1])
			i = end
		default:
			b.WriteByte(c)
		}
	}
	doc, err := syntax.NewParser(syntax.Variant(syntax.LangZsh)).Document(strings.NewReader(b.String()))
	return doc, err == nil
}

// qualifierCodes reads a list of glob qualifiers up to the first text that is
// not one, and returns the code it runs.
func qualifierCodes(text string) []string {
	var codes []string
	i := 0
	if strings.HasPrefix(text, "#q") {
		i = 2
	}
	// delimited reads a string between delimiters, as in e:code: or e[code].
	delimited := func() (string, bool) {
		if i >= len(text) {
			return "", false
		}
		shut := text[i : i+1]
		if at := strings.IndexByte("([{<", text[i]); at >= 0 {
			shut = ")]}>"[at : at+1]
		}
		rest := text[i+1:]
		end := strings.LastIndex(rest, shut)
		if first := strings.Index(rest, shut); first >= 0 && first < end {
			// The code ends at the first delimiter. Read to the last one too:
			// it can stand in quotes that are gone by now.
			codes = append(codes, rest[:end])
			end = first
		}
		if end < 0 {
			return rest, false
		}
		i += end + 2
		return rest[:end], true
	}
	skip := func(chars string) {
		for i < len(text) && strings.IndexByte(chars, text[i]) >= 0 {
			i++
		}
	}
	command := func() bool {
		if text[i] == 'e' {
			i++
			code, more := delimited()
			codes = append(codes, code)
			return more
		}
		i++
		from := i
		for i < len(text) && (text[i] == '_' || text[i] == '-' || text[i] == '.' || asciiLetter(text[i]) || text[i] >= '0' && text[i] <= '9' || text[i] >= 0x80) {
			i++
		}
		codes = append(codes, text[from:i])
		return i > from
	}
	for i < len(text) {
		c := text[i]
		switch {
		case c == 'e' || c == '+':
			if !command() {
				return codes
			}
		case c == 'o' || c == 'O':
			i++
			if i < len(text) && (text[i] == 'e' || text[i] == '+') {
				if !command() {
					return codes
				}
			} else {
				i++
			}
		case c == 'P' || c == 'f' && i+1 < len(text) && strings.IndexByte("0123456789=+-", text[i+1]) < 0:
			i++
			codesBefore := len(codes)
			_, more := delimited()
			codes = codes[:codesBefore]
			if !more {
				return codes
			}
		case (c == 'u' || c == 'g') && i+1 < len(text) && (text[i+1] < '0' || text[i+1] > '9'):
			i++
			codesBefore := len(codes)
			_, more := delimited()
			codes = codes[:codesBefore]
			if !more {
				return codes
			}
		case strings.IndexByte("dlugamcLYf", c) >= 0:
			i++
			skip("MwhmskKpPgGtT=+-0123456789")
		case c == '[':
			end := strings.IndexByte(text[i:], ']')
			if end < 0 {
				return codes
			}
			i += end + 1
		case strings.IndexByte("/F.@=p*%bcrwxAIERWXsStUGNDMTn^-,", c) >= 0:
			i++
		default: // Modifiers, or not a list of qualifiers.
			return codes
		}
	}
	return codes
}

// globValue checks the values of a variable that zsh reads as a pattern, as in
// ${~x}.
func (w *walker) globValue(p syntax.WordPart) *finding {
	x, ok := p.(*syntax.ParamExp)
	if w.forms == nil || w.dialect != zsh || !ok || x.GlobSubst != syntax.OptOn && !w.forms.globValues {
		return nil
	}
	plain := *x
	plain.GlobSubst = syntax.OptUnset
	for _, text := range w.wordCode(&syntax.Word{Parts: []syntax.WordPart{&plain}}).texts {
		// Any group can be the one that ends the pattern.
		for i, c := range text {
			if c != '(' {
				continue
			}
			if f := w.runQualifiers(strings.TrimSuffix(text[i+1:], ")"), x); f != nil {
				return f
			}
		}
	}
	return nil
}

// expandedAgain checks ${(e)x}, which expands the value like a here-document,
// and ${(%)x}, which expands it like a prompt.
func (w *walker) expandedAgain(p *syntax.ParamExp) *finding {
	if w.forms == nil || p.Flags == nil {
		return nil
	}
	flags := parseFlags(p.Flags)
	again := flags.has('e')
	if !again && !flags.has('%') {
		return nil
	}
	if again && w.mentions(p) {
		return &finding{Rule: "code-mentions-push", Detail: "${(e)...} expands text that mentions a push"}
	}
	var c codeText
	list, dropped := w.formExpansions(p)
	if dropped {
		return &finding{Rule: "word-limit", Detail: "too many values, or values not known, for an expansion run as a prompt"}
	}
	for _, e := range list {
		c.texts = append(c.texts, strings.Join(e.fields, " "))
	}
	return w.promptCode(&c, w.base)
}

// formCall checks the commands of zsh, and the matching ones of bash, that run
// one of their arguments as code.
func (w *walker) formCall(prog string, args []value, ctx gitContext) *finding {
	switch prog {
	case "print":
		// Options stand alone or together, before the first operand.
		prompt, raw, at := false, false, len(args)
		for i, a := range args {
			if !a.known || !strings.HasPrefix(a.text, "-") || a.text == "-" {
				at = i
				break
			}
			if a.text == "--" {
				at = i + 1
				break
			}
			prompt = prompt || strings.ContainsRune(a.text, 'P')
			raw = raw || strings.ContainsAny(a.text, "rR")
		}
		if !prompt {
			return nil
		}
		c := valuesCode(args[at:])
		if !raw {
			// print decodes backslash escapes, as in \', before the prompt.
			for _, text := range c.texts {
				if decoded := decodeANSIC(text); decoded != text {
					c.texts = append(c.texts, decoded)
				}
			}
		}
		return w.promptCode(c, ctx)
	}
	return nil
}

// valuesCode is the code text of arguments joined with blanks.
func valuesCode(args []value) *codeText {
	parts := make([]string, len(args))
	for i, a := range args {
		parts[i] = a.code()
	}
	return &codeText{texts: []string{strings.Join(parts, " ")}}
}

// spacedBraces rewrites two forms whose words zsh reads as it would at the
// start of a command, where the parser reads plain words:
//   - A { that starts a brace group right at its first word, as in {x=git,
//     gets a blank after it.
//   - The reserved word nocorrect, as in nocorrect x=git, becomes blanks. It
//     only turns off spelling correction, which a script does not use.
//
// In both, x=git is then an assignment.
//
// ok is false when the rewritten text does not parse: zsh reads it so.
func spacedBraces(src string, file *syntax.File) (string, *syntax.File, bool) {
	var at []int
	blank := map[int]int{} // offset of a nocorrect word: its length
	syntax.Walk(file, func(node syntax.Node) bool {
		switch x := node.(type) {
		case *syntax.Block:
			if i := int(x.Lbrace.Offset()) + 1; x.Lbrace.IsValid() && i < len(src) && src[i-1] == '{' && !strings.ContainsRune(" \t\n;}", rune(src[i])) {
				at = append(at, i)
			}
		case *syntax.CallExpr:
			for j := 0; j+1 < len(x.Args) && x.Args[j].Lit() == "nocorrect"; j++ {
				i := int(x.Args[j].Pos().Offset())
				if i+len("nocorrect") <= len(src) && src[i:i+len("nocorrect")] == "nocorrect" {
					at = append(at, i)
					blank[i] = len("nocorrect")
				}
			}
		}
		return true
	})
	if len(at) == 0 {
		return src, file, true
	}
	slices.Sort(at)
	at = slices.Compact(at)
	var b strings.Builder
	last := 0
	for _, i := range at {
		b.WriteString(src[last:i])
		if n := blank[i]; n > 0 {
			b.WriteString(strings.Repeat(" ", n))
			last = i + n
			continue
		}
		b.WriteByte(' ')
		last = i
	}
	b.WriteString(src[last:])
	spaced, err := syntax.NewParser(syntax.Variant(syntax.LangZsh)).Parse(strings.NewReader(b.String()), "")
	if err != nil {
		return src, file, false
	}
	return b.String(), spaced, true
}

const maxTableFunctions = 64

var functionName = regexp.MustCompile("^[^\\s;&|<>()$'\"`\\\\{}=]+$")

// functionCode checks the code that zsh's functions table gives a function, as
// in functions[f]='code', and reads the text again with each such function
// defined in front, so that a call passes its arguments.
func (w *walker) functionCode(src string, base gitContext) *finding {
	if w.forms == nil || w.dialect != zsh {
		return nil
	}
	var defs []string
	var found *finding
	define := func(index syntax.ArithmExpr, word *syntax.Word) {
		if word == nil || found != nil {
			return
		}
		c := w.wordCode(word)
		if found = w.laterCode(c, zsh, w.base); found != nil {
			return
		}
		name := ""
		if index != nil {
			name = arithmText(index)
		}
		if !functionName.MatchString(name) {
			return
		}
		for _, text := range c.texts {
			if strings.Contains(text, unknownField) {
				continue
			}
			if len(defs) >= maxTableFunctions {
				found = &finding{Rule: "word-limit", Detail: "too many functions set through the functions table"}
				return
			}
			defs = append(defs, name+"() {\n"+text+"\n}\n")
		}
	}
	syntax.Walk(w.file, func(node syntax.Node) bool {
		x, ok := node.(*syntax.Assign)
		if found != nil {
			return false
		}
		if !ok || x.Name == nil || x.Name.Value != "functions" {
			return true
		}
		define(x.Index, x.Value)
		if x.Array != nil {
			for i, e := range x.Array.Elems {
				define(e.Index, e.Value)
				// zsh also takes a list of names and values.
				if i%2 == 1 && e.Index == nil && x.Array.Elems[i-1].Index == nil {
					define(x.Array.Elems[i-1].Value, e.Value)
				}
			}
		}
		return true
	})
	if found != nil || len(defs) == 0 || base.functionsDone {
		return found
	}
	base.functionsDone = true
	return w.inspection.walkSource(strings.Join(defs, "")+src, zsh, false, w.depth+1, base, nil)
}

// userShellCode reads the code that script -c hands to the user's shell as
// zsh too. Other wrappers that take code run sh, or are read elsewhere.
func (w *walker) userShellCode(prog string, code value, ctx gitContext) *finding {
	if prog != "script" {
		return nil
	}
	for _, split := range []bool{false, true} {
		text, f := wrapperCodeText([]value{code}, split)
		if f == nil {
			f = w.inspection.walkSource(text, zsh, false, w.depth+1, ctx, nil)
		}
		if f != nil {
			return f
		}
	}
	return nil
}

// evalReplaced reads the text again with each eval of literal words replaced by
// the code it runs, so that what that code sets, such as a variable or a
// function, is known to the commands after it. The code can hold another
// eval of literal words, so the result is read in the same way, up to
// maxEvalRounds times; one more asks.
func (w *walker) evalReplaced(src string, base gitContext) *finding {
	if w.forms == nil || !strings.Contains(src, "eval") {
		return nil
	}
	type edit struct {
		start, end int
		text       string
	}
	var edits []edit
	syntax.Walk(w.file, func(node syntax.Node) bool {
		call, ok := node.(*syntax.CallExpr)
		if !ok {
			return true
		}
		name, words, unknown := shellBuiltin(call.Args)
		if unknown || name != "eval" {
			return true
		}
		if len(words) > 0 && words[0].Lit() == "--" {
			words = words[1:]
		}
		parts := make([]string, 0, len(words))
		for _, word := range words {
			v := evalWord(word)
			if !v.known {
				return true
			}
			parts = append(parts, v.text)
		}
		start, end := int(call.Pos().Offset()), int(call.End().Offset())
		if start < end && end <= len(src) {
			edits = append(edits, edit{start, end, strings.Join(parts, " ")})
		}
		return true
	})
	if len(edits) == 0 {
		return nil
	}
	if base.evalRounds >= maxEvalRounds {
		return &finding{Rule: "word-limit", Detail: "evals of literal words nested too deep"}
	}
	slices.SortFunc(edits, func(a, b edit) int { return a.start - b.start })
	var b strings.Builder
	last := 0
	for _, e := range edits {
		if e.start < last {
			continue // Inside an eval already replaced.
		}
		b.WriteString(src[last:e.start])
		// Braces keep the code one command, as eval runs it.
		b.WriteString("{ " + e.text + "\n}")
		last = e.end
	}
	b.WriteString(src[last:])
	base.evalRounds++
	return w.inspection.walkSource(b.String(), w.dialect, false, w.depth+1, base, nil)
}

// maxEvalRounds is how deep evals of literal words are read inside each other.
const maxEvalRounds = 4
