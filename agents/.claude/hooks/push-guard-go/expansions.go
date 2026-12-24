package main

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// What an expansion with flags, modifiers, subscripts or operators makes of the
// values the guard knows. Only the walk for the zsh forms uses this, beside the
// unknown reading of the same expansion.

const (
	maxExpansionForms = 16      // values kept for one expansion
	maxExpansionDepth = 6       // nested and indirect expansions
	maxExpansionText  = 4 << 10 // bytes of a value that patterns are tried on
)

// expansion is one possible result: a list of fields, or a single one. The
// texts may hold unknownField.
type expansion struct {
	fields []string
	list   bool // from an array, or split
}

func scalars(texts []string) []expansion {
	var out []expansion
	for _, t := range texts {
		out = append(out, expansion{fields: []string{t}})
	}
	return out
}

// bound removes values that repeat. Past maxExpansionForms values, or a value
// of more than maxBraceFields fields, the expansion cannot be told: keeping
// only some values could leave out the one the shell uses.
func (w *walker) bound(list []expansion) []expansion {
	var out []expansion
	for _, e := range list {
		if slices.ContainsFunc(out, func(o expansion) bool { return o.list == e.list && slices.Equal(o.fields, e.fields) }) {
			continue
		}
		if len(out) == maxExpansionForms || len(e.fields) > maxBraceFields {
			w.drop()
			return nil
		}
		out = append(out, e)
	}
	return out
}

// drop records that the current expansion left out a known value, because
// a bound was reached or a step cannot tell what it makes of the value.
func (w *walker) drop() { w.forms.dropped = true }

// modelledFlags are the parameter flags whose effect expansions models, or
// that leave the text as it is for this purpose.
const modelledFlags = "@jFsf0zLUCQaOokvePp%qu~A"

// expansionParts are the readings of an expansion inside a word.
func (w *walker) expansionParts(p *syntax.ParamExp, quoted bool) [][]fieldPart {
	var rows [][]fieldPart
	list, dropped := w.formExpansions(p)
	if dropped {
		// In command position this asks (word-limit).
		rows = append(rows, []fieldPart{{value: value{multi: true, limited: true}}})
	}
	for _, e := range list {
		if e.list && quoted {
			// "$a" joins the fields and "${(@)a}" keeps them.
			rows = append(rows, []fieldPart{{value: expandedValue(strings.Join(e.fields, " "))}})
		}
		var row []fieldPart
		for _, f := range e.fields {
			if f == "" && !quoted {
				continue
			}
			row = append(row, fieldPart{value: expandedValue(f), broken: len(row) > 0})
		}
		rows = append(rows, row)
		if !quoted && len(row) == 1 && row[0].known {
			// bash splits it, and zsh does with some options or as a pattern.
			rows = append(rows, []fieldPart{{value: row[0].value, split: true}})
		}
	}
	return rows
}

// formExpansions is expansions for one expansion of the text, and whether it
// left out a known value.
func (w *walker) formExpansions(p *syntax.ParamExp) ([]expansion, bool) {
	outer := w.forms.dropped
	w.forms.dropped = false
	list := w.expansions(p, 0)
	dropped := w.forms.dropped
	w.forms.dropped = outer || dropped
	return list, dropped
}

func expandedValue(text string) value {
	v := printedValue(text)
	v.multi = false
	return v
}

// expansions returns the values an expansion can have, or nil when it cannot
// tell.
func (w *walker) expansions(p *syntax.ParamExp, depth int) []expansion {
	if w.forms == nil || p.Length || p.Width || p.IsSet || p.Names != 0 {
		return nil
	}
	if depth > maxExpansionDepth {
		w.drop()
		return nil
	}
	flags := parseFlags(p.Flags)
	if strings.Trim(flags.letters, modelledFlags) != "" {
		w.drop() // A flag that changes the text in a way not modelled.
		return nil
	}
	list := w.expansionBase(p, depth)
	if p.Excl || flags.has('P') {
		var named []expansion
		for _, e := range list {
			for _, name := range e.fields {
				named = append(named, w.namedExpansion(name, depth+1)...)
			}
		}
		list = named
	}
	list = w.bound(list)
	if p.Index != nil {
		for _, index := range append([]syntax.ArithmExpr{p.Index}, p.Subscripts...) {
			var picked []expansion
			for _, e := range list {
				picked = append(picked, w.subscript(e, index)...)
			}
			list = w.bound(picked)
		}
	}
	if operand := parameterOperand(p); operand != nil {
		texts := scalars(w.wordCode(operand).texts)
		if p.Exp.Op == syntax.AlternateUnset || p.Exp.Op == syntax.AlternateUnsetOrNull {
			list = nil
		}
		list = w.bound(append(texts, list...))
	} else if p.Exp != nil {
		list = w.eachText(list, w.operator(p.Exp))
	}
	if p.Slice != nil {
		list = w.slice(list, p.Slice)
	}
	if p.Repl != nil {
		list = w.replaced(list, p.Repl)
	}
	for _, m := range p.Modifiers {
		list = w.eachText(list, modifier(m.Value))
	}
	return w.bound(flags.apply(list, p.Split == syntax.OptOn))
}

// expansionBase is the value before any flag, subscript or operator.
func (w *walker) expansionBase(p *syntax.ParamExp, depth int) []expansion {
	switch nested := p.NestedParam.(type) {
	case nil:
	case *syntax.ParamExp:
		return w.expansions(nested, depth+1)
	default:
		return scalars(w.wordCode(&syntax.Word{Parts: []syntax.WordPart{nested}}).texts)
	}
	if p.Param == nil {
		return []expansion{{fields: []string{""}}}
	}
	return w.variable(p.Param.Value)
}

// variable returns the values a variable can have.
func (w *walker) variable(name string) []expansion {
	if name == "@" || name == "*" || strings.Trim(name, "0123456789") == "" {
		if w.positionals == nil {
			return nil
		}
		texts := make([]string, len(w.positionals))
		for i, v := range w.positionals {
			texts[i] = v.code()
		}
		if name == "@" || name == "*" {
			return []expansion{{fields: texts, list: true}}
		}
		if i, err := strconv.Atoi(name); err == nil && i > 0 && i <= len(texts) {
			return scalars(texts[i-1 : i])
		}
		return nil
	}
	list := scalars(w.constants[name])
	if a, ok := w.arrayLiterals[name]; ok {
		texts := make([]string, len(a.fields))
		for i, v := range a.fields {
			texts[i] = v.code()
		}
		list = append(list, expansion{fields: texts, list: true})
	}
	return list
}

// namedExpansion reads the variable that a value names, also with a subscript.
func (w *walker) namedExpansion(name string, depth int) []expansion {
	variable, _, _ := strings.Cut(name, "[")
	if !syntax.ValidName(variable) {
		return nil
	}
	word, err := syntax.NewParser(syntax.Variant(w.dialect.lang())).Document(strings.NewReader("${" + name + "}"))
	if err != nil || len(word.Parts) != 1 {
		return nil
	}
	p, ok := word.Parts[0].(*syntax.ParamExp)
	if !ok {
		return nil
	}
	return w.expansions(p, depth)
}

// eachText changes every field of every value. change returns nil when it
// cannot tell.
func (w *walker) eachText(list []expansion, change func(string) []string) []expansion {
	var out []expansion
	for _, e := range list {
		if !e.list {
			for _, f := range e.fields {
				texts := change(f)
				if len(texts) == 0 {
					w.drop()
				}
				out = append(out, scalars(texts)...)
			}
			continue
		}
		changed := expansion{list: true}
		for _, f := range e.fields {
			texts := change(f)
			if len(texts) == 0 {
				w.drop()
				changed.fields = nil
				break
			}
			changed.fields = append(changed.fields, texts[0])
		}
		if changed.fields != nil {
			out = append(out, changed)
		}
	}
	return w.bound(out)
}

// subscript picks what ${x[index]} selects from a value.
func (w *walker) subscript(e expansion, index syntax.ArithmExpr) []expansion {
	flags := ""
	if f, ok := index.(*syntax.FlagsArithm); ok {
		flags, index = f.Flags.Value, f.X
	}
	text := arithmText(index)
	if text == "@" || text == "*" {
		return []expansion{e}
	}
	if strings.ContainsAny(flags, "wf") && !e.list {
		e = expansion{fields: strings.Fields(e.fields[0]), list: true}
	}
	from, to, isRange := strings.Cut(text, ",")
	start, startErr := strconv.Atoi(strings.TrimSpace(from))
	end, endErr := start, error(nil)
	if isRange {
		end, endErr = strconv.Atoi(strings.TrimSpace(to))
	}
	if startErr != nil || endErr != nil || strings.ContainsAny(flags, "rRiIkKn") {
		if !e.list {
			w.drop()
			return nil
		}
		// A key of an associative array, or an index that is not known.
		var picked []expansion
		for i, f := range e.fields {
			if i%2 == 1 && e.fields[i-1] == text {
				return scalars([]string{f})
			}
			picked = append(picked, scalars([]string{f})...)
		}
		return w.bound(picked)
	}
	size := len(e.fields)
	if !e.list {
		size = len(e.fields[0])
	}
	place := func(i int) int { // zero-based
		switch {
		case i < 0:
			return size + i
		case w.dialect == zsh:
			return i - 1
		}
		return i
	}
	first, last := max(place(start), 0), min(place(end), size-1)
	if w.dialect != zsh && !e.list {
		// bash has no subscripts of plain text; ${x[0]} is the text.
		if start == 0 {
			return []expansion{e}
		}
		return nil
	}
	if first > last {
		return []expansion{{fields: []string{""}}}
	}
	if !e.list {
		return scalars([]string{e.fields[0][first : last+1]})
	}
	return []expansion{{fields: e.fields[first : last+1], list: isRange}}
}

// arithmText is the source text of a plain subscript or number, or "".
func arithmText(e syntax.ArithmExpr) string {
	switch x := e.(type) {
	case *syntax.Word:
		return evalWord(x).text
	case *syntax.UnaryArithm:
		if x.Op == syntax.Minus && !x.Post {
			return "-" + arithmText(x.X)
		}
	case *syntax.ParenArithm:
		return arithmText(x.X)
	case *syntax.BinaryArithm:
		if x.Op == syntax.Comma {
			return arithmText(x.X) + "," + arithmText(x.Y)
		}
	}
	return ""
}

func (w *walker) slice(list []expansion, s *syntax.Slice) []expansion {
	from, err := strconv.Atoi(strings.TrimSpace(arithmText(s.Offset)))
	length, hasLength := 0, s.Length != nil
	if err == nil && hasLength {
		length, err = strconv.Atoi(strings.TrimSpace(arithmText(s.Length)))
	}
	if err != nil {
		return w.substrings(list)
	}
	bounds := func(size int) (int, int) {
		start, end := from, size
		if start < 0 {
			start += size
		}
		if hasLength && length < 0 {
			end = size + length
		} else if hasLength {
			end = min(size, start+length)
		}
		start = min(max(start, 0), size)
		return start, max(end, start)
	}
	var out []expansion
	for _, e := range list {
		if e.list {
			start, end := bounds(len(e.fields))
			out = append(out, expansion{fields: e.fields[start:end], list: true})
			continue
		}
		start, end := bounds(len(e.fields[0]))
		out = append(out, scalars([]string{e.fields[0][start:end]})...)
	}
	return out
}

// pattern turns a shell pattern into a regular expression. Extended zsh
// operators are not known.
func (w *walker) pattern(word *syntax.Word) (*regexp.Regexp, bool) {
	var b strings.Builder
	if word != nil {
		for _, part := range word.Parts {
			lit, ok := part.(*syntax.Lit)
			if !ok {
				texts := w.wordCode(&syntax.Word{Parts: []syntax.WordPart{part}}).texts
				if len(texts) == 0 || strings.Contains(texts[0], unknownField) {
					return nil, false
				}
				b.WriteString(regexp.QuoteMeta(texts[0]))
				continue
			}
			for i := 0; i < len(lit.Value); i++ {
				switch c := lit.Value[i]; c {
				case '\\':
					if i++; i < len(lit.Value) {
						b.WriteString(regexp.QuoteMeta(lit.Value[i : i+1]))
					}
				case '*':
					b.WriteString("(?s:.*)")
				case '?':
					b.WriteString("(?s:.)")
				case '[':
					end := strings.IndexByte(lit.Value[min(i+2, len(lit.Value)):], ']')
					if end < 0 {
						b.WriteString(`\[`)
						continue
					}
					class := lit.Value[i+1 : i+2+end]
					if rest, negated := strings.CutPrefix(class, "!"); negated {
						class = "^" + rest
					}
					b.WriteString("[" + class + "]")
					i += 2 + end
				case '(', ')', '|':
					b.WriteByte(c)
				default:
					b.WriteString(regexp.QuoteMeta(lit.Value[i : i+1]))
				}
			}
		}
	}
	re, err := regexp.Compile("^(?:" + b.String() + ")$")
	return re, err == nil
}

// operator returns what ${x#pattern} and the like do to a text.
func (w *walker) operator(x *syntax.Expansion) func(string) []string {
	unknown := func(string) []string { return nil }
	switch x.Op {
	case syntax.UpperFirst, syntax.LowerFirst, syntax.UpperAll, syntax.LowerAll:
		return func(s string) []string {
			changed := strings.ToUpper(s)
			if x.Op == syntax.LowerFirst || x.Op == syntax.LowerAll {
				changed = strings.ToLower(s)
			}
			if (x.Op == syntax.UpperFirst || x.Op == syntax.LowerFirst) && s != "" {
				changed = changed[:1] + s[1:]
			}
			return []string{changed}
		}
	case syntax.ErrorUnset, syntax.ErrorUnsetOrNull, syntax.OtherParamOps:
		return func(s string) []string { return []string{s} }
	case syntax.RemSmallPrefix, syntax.RemLargePrefix, syntax.RemSmallSuffix, syntax.RemLargeSuffix:
	default:
		return unknown
	}
	re, ok := w.pattern(x.Word)
	if !ok {
		return unknown
	}
	return func(s string) []string {
		if len(s) > maxExpansionText {
			return nil
		}
		for i := range len(s) + 1 {
			cut := i // bytes removed
			if x.Op == syntax.RemLargePrefix || x.Op == syntax.RemLargeSuffix {
				cut = len(s) - i
			}
			if x.Op == syntax.RemSmallPrefix || x.Op == syntax.RemLargePrefix {
				if re.MatchString(s[:cut]) {
					return []string{s[cut:]}
				}
			} else if re.MatchString(s[len(s)-cut:]) {
				return []string{s[:len(s)-cut]}
			}
		}
		return []string{s}
	}
}

// replaced is ${x/orig/with}.
func (w *walker) replaced(list []expansion, r *syntax.Replace) []expansion {
	orig, anchor := r.Orig, byte(0)
	if orig != nil && len(orig.Parts) > 0 {
		if lit, ok := orig.Parts[0].(*syntax.Lit); ok && lit.Value != "" && (lit.Value[0] == '#' || lit.Value[0] == '%') {
			anchor = lit.Value[0]
			bare := *lit
			bare.Value = lit.Value[1:]
			orig = &syntax.Word{Parts: append([]syntax.WordPart{&bare}, orig.Parts[1:]...)}
		}
	}
	re, ok := w.pattern(orig)
	if !ok {
		w.drop()
		return nil
	}
	with := []string{""}
	if r.With != nil {
		with = w.wordCode(r.With).texts
	}
	source := strings.TrimSuffix(strings.TrimPrefix(re.String(), "^"), "$")
	switch anchor {
	case '#':
		source = "^" + source
	case '%':
		source += "$"
	}
	re, err := regexp.Compile(source)
	if err != nil {
		w.drop()
		return nil
	}
	re.Longest()
	var out []expansion
	for _, text := range with {
		out = append(out, w.eachText(list, func(s string) []string {
			if len(s) > maxExpansionText {
				return nil
			}
			if r.All {
				return []string{re.ReplaceAllLiteralString(s, text)}
			}
			at := re.FindStringIndex(s)
			if at == nil {
				return []string{s}
			}
			return []string{s[:at[0]] + text + s[at[1]:]}
		})...)
	}
	return w.bound(out)
}

// modifier is a history-style modifier of zsh, as in ${x:t}.
func modifier(text string) func(string) []string {
	return func(s string) []string {
		name := strings.TrimRight(text, "0123456789")
		count, _ := strconv.Atoi(text[len(name):])
		slash := strings.LastIndexByte(s, '/')
		dot := strings.LastIndexByte(s, '.')
		switch name {
		case "l":
			return []string{strings.ToLower(s)}
		case "u":
			return []string{strings.ToUpper(s)}
		case "t":
			parts := strings.Split(strings.TrimRight(s, "/"), "/")
			return []string{strings.Join(parts[len(parts)-min(max(count, 1), len(parts)):], "/")}
		case "h":
			if count > 0 {
				parts := strings.SplitAfter(s, "/")
				return []string{strings.TrimSuffix(strings.Join(parts[:min(count, len(parts))], ""), "/")}
			}
			if slash < 0 {
				return []string{"."}
			}
			return []string{s[:max(slash, 1)]}
		case "r":
			if dot > slash {
				return []string{s[:dot]}
			}
			return []string{s}
		case "e":
			if dot > slash {
				return []string{s[dot+1:]}
			}
			return []string{""}
		case "Q":
			return []string{unquoted(s)}
		case "q", "x", "a", "A", "c", "P":
			return []string{s}
		}
		if sub := strings.TrimPrefix(text, "g"); len(sub) > 2 && sub[0] == 's' {
			parts := strings.Split(sub[2:], sub[1:2])
			if len(parts) < 2 {
				return nil
			}
			times := 1
			if text[0] == 'g' {
				times = -1
			}
			return []string{strings.Replace(s, parts[0], parts[1], times)}
		}
		return nil
	}
}

// unquoted removes one level of shell quotes.
func unquoted(s string) string {
	word, ok := unquotedDocument(s)
	if !ok {
		return s
	}
	var b strings.Builder
	for _, part := range word.Parts {
		lit, ok := part.(*syntax.Lit)
		if !ok {
			return s
		}
		b.WriteString(unescapeHeredoc(lit.Value))
	}
	return b.String()
}

// expansionFlags are the parameter flags of zsh: ${(flags)name}.
type expansionFlags struct {
	letters     string
	split, join string
	splits      bool
	joins       bool
}

func (f expansionFlags) has(c byte) bool { return strings.IndexByte(f.letters, c) >= 0 }

func parseFlags(lit *syntax.Lit) expansionFlags {
	var f expansionFlags
	if lit == nil {
		return f
	}
	text := lit.Value
	for i := 0; i < len(text); i++ {
		c := text[i]
		arguments := map[byte]int{'s': 1, 'j': 1, 'g': 1, 'Z': 1, 'I': 1, '_': 1, 'l': 3, 'r': 3}[c]
		if arguments == 0 || i+1 == len(text) {
			f.letters += string(rune(c))
			continue
		}
		open := text[i+1]
		shut := open
		if at := strings.IndexByte("([{<", open); at >= 0 {
			shut = ")]}>"[at]
		}
		for n := range arguments {
			// More arguments start with the same delimiter.
			if i+1 >= len(text) || text[i+1] != open {
				break
			}
			end := strings.IndexByte(text[i+2:], shut)
			if end < 0 {
				return f
			}
			argument := text[i+2 : i+2+end]
			i += 2 + end
			if f.has('p') {
				argument = decodeANSIC(argument)
			}
			if n == 0 && c == 's' {
				f.split, f.splits = argument, true
			} else if n == 0 && c == 'j' {
				f.join, f.joins = argument, true
			}
		}
	}
	return f
}

// apply does what the flags do to the values, in the order zsh does it.
func (f expansionFlags) apply(list []expansion, splitsWords bool) []expansion {
	var out []expansion
	for _, e := range list {
		if e.list && (f.has('k') != f.has('v')) {
			// The keys or the values of an associative array, or all of an array.
			var some []string
			for i, field := range e.fields {
				if (i%2 == 0) == f.has('k') {
					some = append(some, field)
				}
			}
			out = append(out, f.change(expansion{fields: some, list: true}, splitsWords))
		}
		out = append(out, f.change(e, splitsWords))
	}
	return out
}

func (f expansionFlags) change(e expansion, splitsWords bool) expansion {
	fields := slices.Clone(e.fields)
	switch {
	case f.joins:
		fields, e.list = []string{strings.Join(fields, f.join)}, false
	case f.has('F'):
		fields, e.list = []string{strings.Join(fields, "\n")}, false
	}
	by := func(split func(string) []string) {
		var parts []string
		for _, field := range fields {
			parts = append(parts, split(field)...)
		}
		fields, e.list = parts, true
	}
	switch {
	case f.splits:
		by(func(s string) []string { return strings.Split(s, f.split) })
	case f.has('f'):
		by(func(s string) []string { return strings.Split(s, "\n") })
	case f.has('0'):
		by(func(s string) []string { return strings.Split(s, "\x00") })
	case f.has('z'), splitsWords:
		by(strings.Fields)
	}
	for i := range fields {
		if f.has('L') {
			fields[i] = strings.ToLower(fields[i])
		}
		if f.has('U') {
			fields[i] = strings.ToUpper(fields[i])
		}
		if f.has('C') && fields[i] != "" {
			fields[i] = strings.ToUpper(fields[i][:1]) + strings.ToLower(fields[i][1:])
		}
		if f.has('Q') {
			fields[i] = unquoted(fields[i])
		}
	}
	switch {
	case f.has('a') && f.has('O'):
		slices.Reverse(fields)
	case f.has('o') && !f.has('a'):
		slices.Sort(fields)
	case f.has('O'):
		slices.Sort(fields)
		slices.Reverse(fields)
	}
	e.fields = fields
	return e
}

var shortModifier = regexp.MustCompile(`^:(?:[aAcehlPqQrtux][0-9]*|g?s([/:,|]).*)`)

// attachModifiers moves the modifiers after $x, which the parser reads as text,
// into the expansion: $x:t is ${x:t}.
func attachModifiers(root syntax.Node) {
	attach := func(parts []syntax.WordPart) {
		for i, part := range parts[:max(len(parts)-1, 0)] {
			x, ok := part.(*syntax.ParamExp)
			lit, isLit := parts[i+1].(*syntax.Lit)
			if !ok || !isLit || !x.Short || len(x.Modifiers) > 0 {
				continue
			}
			for {
				m := shortModifier.FindString(lit.Value)
				if m == "" {
					break
				}
				if name := strings.TrimPrefix(m[1:], "g"); name[0] == 's' {
					// s/old/new/ ends at its third delimiter, if it has one.
					pieces := strings.SplitN(m, name[1:2], 4)
					m = strings.Join(pieces[:min(3, len(pieces))], name[1:2])
					if len(pieces) == 4 {
						m += name[1:2]
					}
				}
				x.Modifiers = append(x.Modifiers, &syntax.Lit{Value: m[1:]})
				lit.Value = lit.Value[len(m):]
			}
		}
	}
	syntax.Walk(root, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.Word:
			attach(x.Parts)
		case *syntax.DblQuoted:
			attach(x.Parts)
		}
		return true
	})
}

// substrings is what a slice whose offset or length is not known can make of
// the values: any part of a text. A list, or more parts than the bound, cannot
// be told.
func (w *walker) substrings(list []expansion) []expansion {
	var out []expansion
	for _, e := range list {
		if e.list || len(e.fields[0]) > maxExpansionForms {
			w.drop()
			return nil
		}
		text := e.fields[0]
		for i := 0; i <= len(text); i++ {
			for j := i; j <= len(text); j++ {
				out = append(out, expansion{fields: []string{text[i:j]}})
			}
		}
	}
	return w.bound(out)
}
