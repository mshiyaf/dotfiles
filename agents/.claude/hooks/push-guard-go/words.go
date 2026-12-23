package main

import (
	"strconv"
	"strings"
	"unicode/utf8"

	"mvdan.cc/sh/v3/syntax"
)

// value is what the walker knows about one shell word after expansion.
// An unknown word may also be "multi": it can expand to zero or several fields
// (an unquoted expansion, a glob, a brace, "$@"), so it can carry or hide a push.
type value struct {
	text string // the text if known; the literal parts otherwise
	// prefix is the literal text before the first unknown part (all of it if known).
	prefix  string
	suffix  string // literal text after the last unknown part
	known   bool
	multi   bool
	glob    bool
	array   bool   // an unknown value from an array or positional parameter
	pattern string // simple glob pattern, when known
	brace   bool   // a field from a word that expands into several fields
	limited bool   // expansion exceeded a bound
	// marked is the text with unknownField for each unknown part.
	marked string
	word   *syntax.Word // the source word, when there is one
}

func knownValue(s string) value { return value{text: s, prefix: s, known: true} }

// evalWord evaluates a word to a value. It never fails: unsupported parts are
// reported by the walker, which visits every word separately.
func evalWord(w *syntax.Word) value {
	v := value{known: true}
	if w == nil {
		return v
	}
	for _, part := range w.Parts {
		evalPart(&v, part, false)
		if v.known {
			v.prefix = v.text
		}
	}
	return v
}

// A heredoc body has literal text and expansions. Without delimiter quoting,
// backslashes can quote dollar signs, backticks, backslashes and newlines.
func evalHeredoc(r *syntax.Redirect) value {
	var b strings.Builder
	unquoted := heredocUnquoted(r)
	for _, part := range r.Hdoc.Parts {
		lit, ok := part.(*syntax.Lit)
		if !ok {
			return value{}
		}
		s := lit.Value
		if unquoted && strings.ContainsRune(s, '\\') {
			s = unescapeHeredoc(s)
		}
		b.WriteString(s)
	}
	return knownValue(b.String())
}

func evalPart(v *value, part syntax.WordPart, quoted bool) {
	switch p := part.(type) {
	case *syntax.Lit:
		if quoted {
			v.text += unescapeDouble(p.Value)
			v.marked += unescapeDouble(p.Value)
			return
		}
		text, glob, single := unescapeUnquoted(p.Value)
		v.text += text
		v.marked += text
		if glob {
			v.known, v.multi, v.glob = false, true, true
		} else if single {
			v.known = false
		}
	case *syntax.SglQuoted:
		text := p.Value
		if p.Dollar {
			text = decodeANSIC(p.Value)
		}
		v.marked += text
		if strings.Contains(text, unknownField) {
			// Quotes around an unknown part of generated code.
			text, v.known = strings.ReplaceAll(text, unknownField, ""), false
		}
		v.text += text
	case *syntax.DblQuoted:
		for _, q := range p.Parts {
			evalPart(v, q, true)
		}
	case *syntax.ParamExp:
		v.marked += unknownField
		if p.Param != nil && p.Param.Value == unknownFieldName {
			v.known = false
			return
		}
		v.array = v.array || p.Index != nil || paramIsPositional(p)
		v.known = false
		if !quoted || paramIsList(p) {
			v.multi = true
		}
	case *syntax.CmdSubst, *syntax.ArithmExp:
		v.marked += unknownField
		v.known = false
		if !quoted {
			v.multi = true
		}
	case *syntax.ExtGlob:
		v.marked += unknownField
		v.known, v.multi, v.glob = false, true, true
	case *syntax.ProcSubst:
		// Expands to one /dev/fd path.
		v.marked += unknownField
		v.known = false
	default:
		// ExtGlob, BraceExp and anything newer: could be any number of fields.
		v.marked += unknownField
		v.known, v.multi = false, true
	}
}

func paramIsPositional(p *syntax.ParamExp) bool {
	if p.Param == nil {
		nested, ok := p.NestedParam.(*syntax.ParamExp)
		return ok && paramIsPositional(nested)
	}
	name := p.Param.Value
	return name == "@" || name == "*" ||
		name != "" && strings.Trim(name, "0123456789") == ""
}

// paramIsList reports a quoted expansion that still gives one field per element:
// "$@", "${@...}", "${a[@]}".
func paramIsList(p *syntax.ParamExp) bool {
	if p.Param != nil && p.Param.Value == "@" {
		return true
	}
	if w, ok := p.Index.(*syntax.Word); ok && w.Lit() == "@" {
		return true
	}
	if p.Flags != nil || p.Split == syntax.OptOn || p.NestedParam != nil {
		// zsh flags such as (f) or (s:...:) split even inside quotes; = forces splitting.
		return true
	}
	return false
}

// unescapeDouble removes the backslashes that are quoting inside "...".
func unescapeDouble(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			switch s[i+1] {
			case '$', '`', '"', '\\':
				b.WriteByte(s[i+1])
				i++
				continue
			case '\n':
				i++
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// unescapeUnquoted removes quoting backslashes from an unquoted literal and
// reports whether an unescaped glob character makes it a pattern
// (glob), or a leading tilde makes it one unknown field (single).
func unescapeUnquoted(s string) (text string, glob, single bool) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\\' && i+1 < len(s) {
			if s[i+1] != '\n' {
				b.WriteByte(s[i+1])
			}
			i++
			continue
		}
		switch c {
		case '[':
			glob = glob || strings.ContainsRune(s[i+1:], ']')
		case '*', '?', '(', '|', '<', '^', '#':
			// Glob, brace, zsh glob group, numeric range or extendedglob operator.
			// '#' only matters at the start of a word (a comment, already removed)
			// or in zsh extendedglob; both are rare in the positions we check.
			glob = true
		case '~':
			if i == 0 {
				single = true
			} else {
				glob = true
			}
		}
		b.WriteByte(c)
	}
	return b.String(), glob, single
}

// decodeANSIC decodes the body of a $'...' word as bash and zsh do, and
// truncates at the first NUL, as both shells do when the result is an argument.
func decodeANSIC(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '\\' || i+1 >= len(s) {
			if c == 0 {
				return b.String()
			}
			b.WriteByte(c)
			continue
		}
		i++
		switch e := s[i]; e {
		case 'a':
			b.WriteByte('\a')
		case 'b':
			b.WriteByte('\b')
		case 'e', 'E':
			b.WriteByte(0x1b)
		case 'f':
			b.WriteByte('\f')
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'v':
			b.WriteByte('\v')
		case '\\', '\'', '"', '?':
			b.WriteByte(e)
		case 'c':
			if i+1 < len(s) {
				i++
				// As bash's TOCTRL: \c? is DEL, otherwise the low five bits.
				ctl := s[i] & 0x1f
				if s[i] == '?' {
					ctl = 0x7f
				}
				if ctl == 0 {
					return b.String()
				}
				b.WriteByte(ctl)
			} else {
				b.WriteString(`\c`)
			}
		case '0', '1', '2', '3', '4', '5', '6', '7':
			j := i
			for j < len(s) && j < i+3 && s[j] >= '0' && s[j] <= '7' {
				j++
			}
			n, _ := strconv.ParseUint(s[i:j], 8, 16)
			i = j - 1
			if byte(n) == 0 {
				return b.String()
			}
			b.WriteByte(byte(n))
		case 'x', 'u', 'U':
			max := map[byte]int{'x': 2, 'u': 4, 'U': 8}[e]
			j := i + 1
			for j < len(s) && j < i+1+max && isHex(s[j]) {
				j++
			}
			if j == i+1 {
				// No digits: kept as written.
				b.WriteByte('\\')
				b.WriteByte(e)
				continue
			}
			n, _ := strconv.ParseUint(s[i+1:j], 16, 32)
			i = j - 1
			if n == 0 {
				return b.String()
			}
			if e == 'x' {
				b.WriteByte(byte(n))
			} else if n <= utf8.MaxRune {
				b.WriteRune(rune(n))
			}
		default:
			b.WriteByte('\\')
			b.WriteByte(e)
		}
	}
	return b.String()
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// dropUnknownEscapes rewrites $'...' words as zsh reads them: it drops the
// backslash of an escape it does not know, where bash keeps it.
func dropUnknownEscapes(file *syntax.File) {
	syntax.Walk(file, func(n syntax.Node) bool {
		q, ok := n.(*syntax.SglQuoted)
		if !ok || !q.Dollar || !strings.Contains(q.Value, `\`) {
			return true
		}
		var b strings.Builder
		for i := 0; i < len(q.Value); i++ {
			if q.Value[i] == '\\' && i+1 < len(q.Value) {
				i++
				if strings.IndexByte(`abeEfnrtvcCMxuU01234567\'"?`, q.Value[i]) >= 0 {
					b.WriteByte('\\')
				}
			}
			b.WriteByte(q.Value[i])
		}
		q.Value = b.String()
		return true
	})
}
