package main

import (
	"fmt"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

const maxBraceFields = 256
const maxFieldChoices = 64
const maxFieldBytes = 128 << 10

type constants map[string][]string

// collectConstants reads literal assignments throughout this parse. A nil
// entry means that some write to the name could not be resolved.
func collectConstants(file *syntax.File) (constants, map[string]bool, map[string]arrayLiteral, []*syntax.ParamExp, bool) {
	cwdChanged := false
	values := constants{}
	arrays := map[string]bool{}
	literals := literalArrays(file)
	var indirectCalls []*syntax.ParamExp
	written := map[string]bool{}
	add := func(name string, v value) {
		if _, tracked := literals[name]; tracked {
			if written[name] {
				delete(literals, name)
			}
			written[name] = true
		}
		old, seen := values[name]
		if !v.known || seen && old == nil || len(old) >= maxFieldChoices {
			values[name] = nil
			return
		}
		for _, s := range old {
			if s == v.text {
				return
			}
		}
		values[name] = append(old, v.text)
	}
	syntax.Walk(file, func(node syntax.Node) bool {
		switch n := node.(type) {
		case *syntax.Assign:
			if n.Name != nil && n.Naked {
				delete(literals, n.Name.Value)
			}
			if n.Name != nil && !n.Naked {
				if n.Array != nil || n.Index != nil {
					arrays[n.Name.Value] = true
				}
				v := literalAssignment(n)
				add(n.Name.Value, v)
			}
		case *syntax.WordIter:
			if n.Name != nil {
				if len(n.Items) == 0 {
					add(n.Name.Value, value{})
				}
				for _, item := range n.Items {
					add(n.Name.Value, evalWord(item))
				}
			}
			for _, name := range n.Names {
				add(name.Value, value{})
			}
		case *syntax.DeclClause:
			declaresArray := false
			for _, a := range n.Args {
				if a.Name != nil && declaresArray {
					arrays[a.Name.Value] = true
				}
				if a.Naked {
					v := evalWord(a.Value)
					if v.known && strings.HasPrefix(v.text, "-") && strings.ContainsAny(v.text, "aA") {
						declaresArray = true
					}
					if v.known && (strings.Contains(v.text, "n") && strings.HasPrefix(v.text, "-") || n.Variant.Value == "nameref") {
						// A reference can assign through any other name.
						add("", value{})
					}
				}
			}
		case *syntax.CallExpr:
			name, args, unknown := shellBuiltin(n.Args)
			cwdChanged = cwdChanged || unknown
			if unknown && len(literals) > 0 {
				p, _ := wholeParameter(args[0])
				indirectCalls = append(indirectCalls, p)
			}
			switch name {
			case "cd", "chdir", "pushd", "popd":
				cwdChanged = true
			case "trap":
				if trapMayRunCode(args) {
					cwdChanged = true
					literals = nil
				}
			case "set", "shift":
				add("@", value{})
				literals = nil
			case "setopt", "unsetopt", "shopt":
				literals = nil
			case "eval", "source", ".", "alias", "autoload", "zmodload":
				add("@", value{})
				add("", value{})
			case "printf":
				if len(args) > 0 {
					option := evalWord(args[0])
					if !option.known || strings.HasPrefix(option.text, "-v") {
						add("", value{})
					}
				}
			case "read", "mapfile", "readarray", "getopts", "unset":
				// Operands can be dynamic, and some have implicit destinations.
				add("", value{})
			}
		case *syntax.ParamExp:
			if n.Param != nil && n.Exp != nil &&
				(n.Exp.Op == syntax.AssignUnset || n.Exp.Op == syntax.AssignUnsetOrNull) {
				delete(literals, n.Param.Value)
			}
		case *syntax.ArithmCmd, *syntax.ArithmExp, *syntax.CStyleLoop, *syntax.LetClause:
			add("", value{})
		}
		return true
	})
	return values, arrays, literals, indirectCalls, cwdChanged
}

// shellBuiltin finds commands that can mutate the current shell, peeling
// modifiers that still run the builtin in that shell.
func shellBuiltin(words []*syntax.Word) (name string, args []*syntax.Word, unknown bool) {
	for len(words) > 0 {
		wordsBefore := words
		name := evalWord(words[0])
		words = words[1:]
		if !name.known {
			return "", wordsBefore, true
		}
		switch name.text {
		case "builtin", "command", "noglob", "nocorrect", "-":
			args := make([]value, len(words))
			for i, word := range words {
				args[i] = evalWord(word)
			}
			invocation, f := wrapperCommand(name.text, wrappers[name.text], args)
			if f != nil {
				return "", wordsBefore, true
			}
			words = words[invocation.pos:]
		default:
			return name.text, words, false
		}
	}
	return "", nil, false
}

func trapMayRunCode(args []*syntax.Word) bool {
	for _, arg := range args {
		v := evalWord(arg)
		if !v.known {
			return true
		}
		switch v.text {
		case "--":
			continue
		case "", "-", "-p", "-l":
			return false
		default:
			return true
		}
	}
	return false
}

func literalAssignment(a *syntax.Assign) value {
	if a.Append || a.Array != nil || a.Index != nil {
		return value{}
	}
	v := knownValue("")
	if a.Value != nil {
		for i, p := range a.Value.Parts {
			if lit, ok := p.(*syntax.Lit); ok {
				s, _, tilde := unescapeUnquoted(lit.Value)
				if tilde && i == 0 {
					return value{}
				}
				v.text += s
			} else {
				evalPart(&v, p, true)
			}
		}
	}
	v.prefix = v.text
	return v
}

// expandWords returns possible argument lists. Each brace expansion contributes
// all of its fields to the same list. Alternative variable values contribute
// separate lists so a consumer never skips over a possible command position.
func (w *walker) expandWords(words []*syntax.Word) [][]value {
	choices := [][]value{make([]value, 0, len(words))}
	for i, word := range words {
		forms := w.wordFields(word)
		if len(choices)*len(forms) > maxFieldChoices {
			for j := i; j < len(words); j++ {
				v := evalWord(words[j])
				if !v.known {
					v.limited = true
				}
				for k := range choices {
					choices[k] = append(choices[k], v)
				}
			}
			break
		}
		choices = joinFields(choices, forms)
	}
	return choices
}

func joinFields(left, right [][]value) [][]value {
	if len(right) == 1 {
		for i := range left {
			left[i] = append(left[i], right[0]...)
		}
		return left
	}
	result := make([][]value, 0, len(left)*len(right))
	for _, l := range left {
		for _, r := range right {
			row := make([]value, 0, len(l)+len(r))
			row = append(row, l...)
			result = append(result, append(row, r...))
		}
	}
	return result
}

func (w *walker) wordFields(word *syntax.Word) [][]value {
	if len(w.aliasArgs) > 0 && int(word.Pos().Offset()) == w.aliasArgsAt {
		if _, changed := w.constants["@"]; changed {
			return [][]value{{{multi: true, array: true}}}
		}
		return [][]value{w.aliasArgs}
	}
	if word.End().Offset()-word.Pos().Offset() > maxFieldBytes {
		return [][]value{{{multi: true, limited: true}}}
	}
	if fields, ok := w.literalListFields(word); ok {
		return [][]value{fields}
	}
	copy := *word
	syntax.SplitBraces(&copy)
	forms, ok := braceParts(copy.Parts)
	if !ok {
		return [][]value{{{multi: true, limited: true}}}
	}
	choices := [][]value{nil}
	for _, parts := range forms {
		fields := w.expandParts(parts, false)
		if len(choices)*len(fields) > maxFieldChoices {
			return [][]value{{{multi: true, limited: true}}}
		}
		if len(forms) > 1 {
			for _, form := range fields {
				for i := range form {
					form[i].brace = true
				}
			}
		}
		choices = joinFields(choices, fields)
	}
	return choices
}

func braceParts(parts []syntax.WordPart) ([][]syntax.WordPart, bool) {
	forms := [][]syntax.WordPart{nil}
	for _, part := range parts {
		b, ok := part.(*syntax.BraceExp)
		if !ok {
			for i := range forms {
				forms[i] = append(forms[i], part)
			}
			continue
		}
		var alts [][]syntax.WordPart
		if b.Sequence {
			alts = braceSequence(b)
			if alts == nil {
				return nil, false
			}
		} else {
			for _, elem := range b.Elems {
				rows, ok := braceParts(elem.Parts)
				if !ok || len(alts)+len(rows) > maxBraceFields {
					return nil, false
				}
				alts = append(alts, rows...)
			}
		}
		if len(forms)*len(alts) > maxBraceFields {
			return nil, false
		}
		next := make([][]syntax.WordPart, 0, len(forms)*len(alts))
		for _, form := range forms {
			for _, alt := range alts {
				row := make([]syntax.WordPart, 0, len(form)+len(alt))
				row = append(row, form...)
				next = append(next, append(row, alt...))
			}
		}
		forms = next
	}
	return forms, true
}

func braceSequence(b *syntax.BraceExp) [][]syntax.WordPart {
	if len(b.Elems) < 2 || len(b.Elems) > 3 {
		return nil
	}
	a, z := b.Elems[0].Lit(), b.Elems[1].Lit()
	start, startErr := strconv.ParseInt(a, 10, 32)
	end, endErr := strconv.ParseInt(z, 10, 32)
	alpha := startErr != nil || endErr != nil
	if alpha {
		if len(a) != 1 || len(z) != 1 || !asciiLetter(a[0]) || !asciiLetter(z[0]) {
			return nil
		}
		start, end = int64(a[0]), int64(z[0])
	}
	step := int64(1)
	if len(b.Elems) == 3 {
		n, err := strconv.ParseInt(b.Elems[2].Lit(), 10, 32)
		if err != nil {
			return nil
		}
		if n != 0 {
			step = max(n, -n)
		}
	}
	width := 0
	for _, s := range []string{a, z} {
		digits := strings.TrimPrefix(s, "-")
		if len(digits) > 1 && digits[0] == '0' {
			width = max(len(a), len(z))
		}
	}
	if start > end {
		step = -step
	}
	var rows [][]syntax.WordPart
	for n := start; (step > 0 && n <= end) || (step < 0 && n >= end); n += step {
		if len(rows) == maxBraceFields {
			return nil
		}
		s := fmt.Sprintf("%0*d", width, n)
		if alpha {
			s = string(rune(n))
		}
		rows = append(rows, []syntax.WordPart{&syntax.Lit{Value: s}})
	}
	return rows
}

func asciiLetter(c byte) bool { return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' }

type fieldPart struct {
	value
	split bool
}

func (w *walker) expandParts(parts []syntax.WordPart, quoted bool) [][]value {
	rows, ok := w.fieldParts(parts, quoted)
	if !ok {
		return [][]value{{{multi: true, limited: true}}}
	}
	result := make([][]value, 0, len(rows))
	for _, row := range rows {
		var fields []value
		var field value
		haveField := false
		add := func(v value) {
			if !haveField {
				field, haveField = v, true
				return
			}
			if field.known {
				field.prefix += v.prefix
			}
			if !v.known {
				field.suffix = v.suffix
			} else if !field.known {
				field.suffix += v.text
			}
			field.text += v.text
			field.known = field.known && v.known
			field.multi = field.multi || v.multi
			field.limited = field.limited || v.limited
			field.glob = field.glob || v.glob
			field.array = field.array || v.array
			field.pattern = ""
		}
		flush := func() {
			if haveField {
				fields = append(fields, field)
				haveField = false
			}
		}
		for _, part := range row {
			if !part.split {
				add(part.value)
				continue
			}
			s := part.text
			for len(s) > 0 {
				i := strings.IndexAny(s, " \t\n")
				if i < 0 {
					i = len(s)
				}
				if i > 0 {
					v := knownValue(s[:i])
					if strings.ContainsAny(v.text, "*?[") {
						v.known, v.multi, v.glob, v.prefix, v.pattern = false, true, true, "", v.text
					}
					add(v)
				}
				s = s[i:]
				if len(s) > 0 {
					flush()
					s = strings.TrimLeft(s, " \t\n")
				}
				if len(fields) > maxBraceFields {
					return [][]value{{{multi: true, limited: true}}}
				}
			}
		}
		flush()
		result = append(result, fields)
	}
	return result
}

func (w *walker) fieldParts(parts []syntax.WordPart, quoted bool) ([][]fieldPart, bool) {
	rows := [][]fieldPart{nil}
	for i, p := range parts {
		var alts [][]fieldPart
		switch p := p.(type) {
		case *syntax.DblQuoted:
			var ok bool
			alts, ok = w.fieldParts(p.Parts, true)
			if !ok {
				return nil, false
			}
			if len(p.Parts) == 0 {
				alts = [][]fieldPart{{{value: knownValue("")}}}
			}
		case *syntax.ParamExp:
			if alt := literalParameterAlternative(p); alt.known {
				alts = append(alts, []fieldPart{{value: alt, split: !quoted}})
			} else if w.inference && parameterOperand(p) != nil {
				// The operand's own globs and defaults.
				operand, ok := w.fieldParts(p.Exp.Word.Parts, quoted)
				if !ok {
					return nil, false
				}
				alts = append(alts, operand...)
			}
			name := simpleParam(p)
			if w.inference && name == "" {
				name = defaultedParam(p)
			}
			if name != "" {
				_, changedIFS := w.constants["IFS"]
				_, unknownWrites := w.constants[""]
				if w.inference && !unknownWrites && !quoted && changedIFS {
					// IFS may leave an unquoted value whole.
					for _, s := range w.constants[name] {
						alts = append(alts, []fieldPart{{value: knownValue(s)}})
					}
				}
				if !unknownWrites && (quoted || !changedIFS) {
					for _, s := range w.constants[name] {
						alts = append(alts, []fieldPart{{value: knownValue(s), split: !quoted}})
						if !quoted && w.dialect == zsh {
							alts = append(alts, []fieldPart{{value: knownValue(s)}})
						}
					}
				}
			}
		case *syntax.CmdSubst:
			if w.inference {
				if out, ok := literalSubstitutionOutput(p); ok {
					alts = append(alts, []fieldPart{{value: knownValue(out), split: !quoted}})
				}
			}
		}
		// Keep the unknown reading beside inferred values. An assignment
		// elsewhere in the tree may never run or may follow this use.
		if _, isDoubleQuote := p.(*syntax.DblQuoted); !isDoubleQuote {
			v := knownValue("")
			evalPart(&v, p, quoted)
			if param, ok := p.(*syntax.ParamExp); ok && param.Param != nil {
				v.array = v.array || w.arrays[param.Param.Value]
			}
			if v.known {
				v.prefix = v.text
			} else if lit, ok := p.(*syntax.Lit); ok && v.multi {
				// Keep the fixed part of simple globs. Extended zsh
				// operators can affect text before the first metacharacter.
				if !strings.ContainsAny(lit.Value, "#^~(<|") {
					v.prefix = literalGlobPrefix(lit.Value)
					if !strings.ContainsRune(lit.Value, '\\') {
						v.pattern = lit.Value
					}
				}
			}
			if lit, ok := p.(*syntax.Lit); ok && w.inference && !quoted && kshGlobAt(parts, i) {
				// The operator is not part of any name the pattern matches.
				name, _, _ := unescapeUnquoted(lit.Value[:len(lit.Value)-1])
				v = value{text: name, prefix: name, multi: true, glob: true}
			}
			alts = append(alts, []fieldPart{{value: v}})
		}
		if len(rows)*len(alts) > maxFieldChoices {
			return nil, false
		}
		if len(alts) == 1 {
			for i := range rows {
				rows[i] = append(rows[i], alts[0]...)
			}
			continue
		}
		var next [][]fieldPart
		for _, row := range rows {
			for _, alt := range alts {
				copy := append([]fieldPart(nil), row...)
				next = append(next, append(copy, alt...))
			}
		}
		rows = next
	}
	return rows, true
}

// kshGlobAt reports a literal ending in a ksh glob operator that the group
// after it belongs to, as in @(git). mvdan's zsh parser splits them.
func kshGlobAt(parts []syntax.WordPart, i int) bool {
	lit, ok := parts[i].(*syntax.Lit)
	if !ok || i+1 == len(parts) || lit.Value == "" || !strings.ContainsRune("@+?*!", rune(lit.Value[len(lit.Value)-1])) {
		return false
	}
	group, ok := parts[i+1].(*syntax.Lit)
	return ok && isGlobGroup(group)
}

// A default, alternate or assignment operand can itself become the word.
func literalParameterAlternative(p *syntax.ParamExp) value {
	if word := parameterOperand(p); word != nil {
		return evalWord(word)
	}
	return value{}
}

func parameterOperand(p *syntax.ParamExp) *syntax.Word {
	if p.Exp == nil {
		return nil
	}
	switch p.Exp.Op {
	case syntax.DefaultUnset, syntax.DefaultUnsetOrNull, syntax.AssignUnset, syntax.AssignUnsetOrNull,
		syntax.AlternateUnset, syntax.AlternateUnsetOrNull:
		return p.Exp.Word
	}
	return nil
}

func literalGlobPrefix(s string) string {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '*', '?', '[':
			prefix, _, _ := unescapeUnquoted(s[:i])
			return prefix
		}
	}
	return ""
}

// A default, assignment or error expansion can return the parameter's value
// directly when the parameter is set.
func defaultedParam(p *syntax.ParamExp) string {
	if p.Exp == nil {
		return ""
	}
	switch p.Exp.Op {
	case syntax.DefaultUnset, syntax.DefaultUnsetOrNull, syntax.AssignUnset, syntax.AssignUnsetOrNull,
		syntax.ErrorUnset, syntax.ErrorUnsetOrNull:
		bare := *p
		bare.Exp = nil
		return simpleParam(&bare)
	}
	return ""
}

func simpleParam(p *syntax.ParamExp) string {
	if p.Param != nil && p.Flags == nil && !p.Excl && !p.Length && !p.Width && !p.IsSet &&
		p.Split == syntax.OptUnset && p.GlobSubst == syntax.OptUnset && p.RcExpand == syntax.OptUnset &&
		p.NestedParam == nil && p.Index == nil && len(p.Subscripts) == 0 && len(p.Modifiers) == 0 &&
		p.Slice == nil && p.Repl == nil && p.Names == 0 && p.Exp == nil {
		return p.Param.Value
	}
	return ""
}

// literalSubstitutionOutput recognizes one plain echo or printf of literal
// words. Command substitution removes trailing newlines from its output.
func literalSubstitutionOutput(cs *syntax.CmdSubst) (string, bool) {
	if len(cs.Stmts) != 1 {
		return "", false
	}
	s := cs.Stmts[0]
	call, ok := s.Cmd.(*syntax.CallExpr)
	if !ok || s.Negated || s.Background || s.Coprocess || len(s.Redirs) > 0 || len(call.Assigns) > 0 || len(call.Args) == 0 {
		return "", false
	}
	prog := evalWord(call.Args[0])
	if !prog.known || prog.text != "echo" && prog.text != "printf" {
		return "", false
	}
	args := make([]string, 0, len(call.Args)-1)
	for i, word := range call.Args[1:] {
		v := evalWord(word)
		if !v.known || (prog.text != "printf" || i != 0) && strings.ContainsRune(v.text, '\\') {
			return "", false
		}
		args = append(args, v.text)
	}
	if prog.text == "echo" {
		if len(args) > 0 && strings.HasPrefix(args[0], "-") {
			return "", false
		}
		return strings.TrimRight(strings.Join(args, " "), "\n"), true
	}
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return "", false
	}
	format := args[0]
	if len(args) == 1 {
		if strings.ContainsAny(format, "%\\") {
			return "", false
		}
		return strings.TrimRight(format, "\n"), true
	}
	// The supported %s formats repeat once per argument.
	sep, ok := map[string]string{"%s": "", "%s ": " ", `%s\n`: "\n", `%s\t`: "\t"}[format]
	if !ok {
		return "", false
	}
	return strings.TrimRight(strings.Join(args[1:], sep)+sep, "\n"), true
}
