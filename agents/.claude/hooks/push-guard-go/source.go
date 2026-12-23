package main

import (
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Fail-closed rules for two places where mvdan's tree does not match what bash
// and zsh run (docs/push-guard-parser.md, "Parser gaps that hide a push").

// span is a byte range [start, end) of the source.
type span struct{ start, end int }

func inSpans(off int, spans []span) bool {
	for _, s := range spans {
		if off >= s.start && off < s.end {
			return true
		}
	}
	return false
}

// literalSpans returns the source ranges whose text is never expanded:
// single-quoted strings and quoted heredoc bodies.
func literalSpans(file *syntax.File) []span {
	var spans []span
	syntax.Walk(file, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.SglQuoted:
			spans = append(spans, span{int(x.Pos().Offset()), int(x.End().Offset())})
		case *syntax.Redirect:
			if isHeredoc(x) && !heredocUnquoted(x) && x.Hdoc != nil && len(x.Hdoc.Parts) > 0 {
				spans = append(spans, span{int(x.Hdoc.Pos().Offset()), int(x.Hdoc.End().Offset())})
			}
		}
		return true
	})
	return spans
}

// checkDollarContinuation denies "$" followed by a backslash-newline outside
// single quotes: mvdan reads "$\<newline>@" as the literals "$" and "@", while
// bash and zsh join the line and expand "$@" (D3, B2).
func checkDollarContinuation(src string, file *syntax.File) *finding {
	if !strings.Contains(src, "$\\\n") {
		return nil
	}
	spans := literalSpans(file)
	for i := 0; ; {
		j := strings.Index(src[i:], "$\\\n")
		if j < 0 {
			return nil
		}
		off := i + j
		if !inSpans(off, spans) {
			return &finding{Rule: "dollar-continuation", Detail: "a $ followed by a line continuation, which the parser misreads"}
		}
		i = off + 1
	}
}

func isHeredoc(r *syntax.Redirect) bool {
	return r.Op == syntax.Hdoc || r.Op == syntax.DashHdoc
}

// heredocUnquoted reports a heredoc whose delimiter has no quoting, so its body
// is expanded and backslash-newlines in it are line continuations.
func heredocUnquoted(r *syntax.Redirect) bool {
	if r.Word == nil {
		return false
	}
	for _, p := range r.Word.Parts {
		lit, ok := p.(*syntax.Lit)
		if !ok || strings.Contains(lit.Value, `\`) {
			return false
		}
	}
	return true
}

// checkHeredocContinuations denies an unquoted heredoc in which bash, after
// joining continued lines, would see the delimiter before mvdan's end of the
// body (F2: "tr\" and "ue" make "true"). mvdan joins those lines in the body
// but does not end the heredoc there, so the commands after it are hidden.
func checkHeredocContinuations(src string, file *syntax.File) *finding {
	var found *finding
	syntax.Walk(file, func(n syntax.Node) bool {
		if found != nil {
			return false
		}
		r, ok := n.(*syntax.Redirect)
		if !ok || !isHeredoc(r) || !heredocUnquoted(r) || r.Hdoc == nil || len(r.Hdoc.Parts) == 0 {
			return true
		}
		start := int(r.Hdoc.Pos().Offset())
		end := len(src)
		if r.ClosePos.IsValid() {
			end = int(r.ClosePos.Offset())
		} else if e := int(r.Hdoc.End().Offset()); e < end {
			end = e
		}
		if start < 0 || start > end || end > len(src) {
			found = &finding{Rule: "heredoc-continuation", Detail: "a heredoc body the guard could not locate"}
			return false
		}
		delim := r.Word.Lit()
		dash := r.Op == syntax.DashHdoc
		for _, anyBackslash := range []bool{false, true} {
			for _, stripJoined := range []bool{false, true} {
				if earlyDelimiter(src[start:end], delim, dash, stripJoined, anyBackslash) {
					found = &finding{Rule: "heredoc-continuation", Detail: "a heredoc delimiter formed by a line continuation, which the parser misreads"}
					return false
				}
			}
		}
		return true
	})
	return found
}

// earlyDelimiter reports whether joining continued lines of body (the text
// between the body start and mvdan's closing delimiter line) produces a line
// equal to delim. Only lines made by a continuation are of interest: a plain
// line equal to delim would have ended the heredoc in mvdan too.
// dash strips leading tabs (<<-) from the first line and, when stripJoined,
// from continued lines as well. anyBackslash treats "\\" before a newline as a
// continuation too, which is stricter than bash.
func earlyDelimiter(body, delim string, dash, stripJoined, anyBackslash bool) bool {
	lines := strings.Split(body, "\n")
	// The text after the last newline belongs to the closing line, not the body.
	lines = lines[:len(lines)-1]
	logical, joined := "", false
	for _, line := range lines {
		if dash && (!joined || stripJoined) {
			line = strings.TrimLeft(line, "\t")
		}
		trailing := len(line) - len(strings.TrimRight(line, `\`))
		if trailing%2 == 1 || (anyBackslash && trailing > 0) {
			logical += line[:len(line)-1]
			joined = true
			continue
		}
		logical += line
		if joined && logical == delim {
			return true
		}
		logical, joined = "", false
	}
	// A continuation on the last body line would join with mvdan's closing line,
	// so bash would not end the heredoc there: the trees disagree, deny.
	return joined
}

// zshReservedAfterAssign are the reserved words zsh refuses after a prefix
// assignment (A=1 repeat 1 ls), which mvdan's zsh parser reads as a command name.
var zshReservedAfterAssign = map[string]bool{"repeat": true, "!": true, "time": true, "coproc": true, "[[": true}

// zshReservedAfterCoproc are the reserved words mvdan's zsh parser reads as
// plain words after coproc, which it takes as a word itself.
var zshReservedAfterCoproc = map[string]bool{
	"!": true, "coproc": true, "{": true, "}": true, "if": true, "for": true, "foreach": true, "while": true,
	"until": true, "repeat": true, "case": true, "select": true, "function": true, "time": true, "[[": true,
	"((": true,
}

// checkZshRejected denies forms zsh refuses to parse but mvdan's zsh parser
// accepts as plain words, so the tree would not be the one zsh runs. Found by
// the Phase 4 fuzz gate, checked against zsh -n.
func checkZshRejected(file *syntax.File) *finding {
	var found *finding
	reject := func(detail string) {
		found = &finding{Rule: "parse-error", Detail: "could not parse as zsh: " + detail}
	}
	syntax.Walk(file, func(n syntax.Node) bool {
		if found != nil {
			return false
		}
		switch x := n.(type) {
		case *syntax.Stmt:
			call, ok := x.Cmd.(*syntax.CallExpr)
			if !ok || len(call.Args) == 0 {
				break
			}
			first := call.Args[0].Lit()
			switch {
			case len(call.Assigns) > 0 && zshReservedAfterAssign[first]:
				reject("an assignment before " + first)
			case first == "coproc" && x.Negated:
				reject("! before coproc")
			case first == "coproc" && len(call.Args) > 1 && zshReservedAfterCoproc[call.Args[1].Lit()]:
				// zsh runs a compound command here; mvdan read it as words.
				reject("coproc before " + call.Args[1].Lit())
			}
		case *syntax.Word:
			for i, part := range x.Parts {
				p, ok := part.(*syntax.ParamExp)
				if !ok || !p.Short || p.Param == nil || p.Param.Value != "$" || i+1 >= len(x.Parts) {
					continue
				}
				rest := ""
				for _, q := range x.Parts[i+1:] {
					if lit, ok := q.(*syntax.Lit); ok {
						rest += lit.Value
					}
				}
				// zsh reads $${ as $ and an expansion that must be closed.
				if strings.HasPrefix(rest, "{") && !strings.Contains(rest, "}") {
					reject("an unclosed $${")
				}
			}
		}
		return found == nil
	})
	return found
}

// zshReserved are the words zsh refuses in command position after an
// assignment, where bash and mvdan read a command name.
var zshReserved = set(
	"!", "[[", "case", "coproc", "do", "done", "elif", "else", "end", "esac", "fi", "for", "foreach", "function",
	"if", "repeat", "select", "then", "time", "until", "while",
)

// checkZshWords denies further text zsh refuses to parse and mvdan's zsh parser
// reads as plain words. Only the inference reading applies it.
func checkZshWords(file *syntax.File) *finding {
	var found *finding
	reject := func(detail string) {
		if found == nil {
			found = &finding{Rule: "parse-error", Detail: "could not parse as zsh: " + detail}
		}
	}
	checkGroups := func(words ...*syntax.Word) {
		for _, word := range words {
			if word == nil {
				continue
			}
			for _, part := range word.Parts {
				if lit, ok := part.(*syntax.Lit); ok && isGlobGroup(lit) && globGroupRejected(lit.Value) {
					reject("an operator or open quote in a glob group")
				}
			}
		}
	}
	syntax.Walk(file, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.Stmt:
			if x.Background && barePrecommand(x) == "coproc" {
				reject("coproc without a command")
			}
			if barePrecommand(x) == "nocorrect" {
				reject("nocorrect without a command")
			}
		case *syntax.BinaryCmd:
			if isPipe(x) && barePrecommand(x.X) == "coproc" {
				reject("coproc without a command")
			}
		case *syntax.CallExpr:
			checkGroups(x.Args...)
			args, assigned := x.Args, len(x.Assigns) > 0
			// mvdan reads coproc and nocorrect, and assignments after them,
			// as words. nocorrect allows no more after it than an assignment.
			if !assigned && len(args) > 0 && (args[0].Lit() == "coproc" || args[0].Lit() == "nocorrect") {
				assigned = args[0].Lit() == "nocorrect"
				args = args[1:]
				for len(args) > 0 && len(args[0].Parts) > 0 {
					lit, ok := args[0].Parts[0].(*syntax.Lit)
					if !ok || !isAssignment(lit.Value) {
						break
					}
					args, assigned = args[1:], true
				}
			}
			if !assigned || len(args) == 0 || len(args[0].Parts) == 0 {
				break
			}
			if lit, ok := args[0].Parts[0].(*syntax.Lit); ok && strings.HasPrefix(lit.Value, "{") {
				reject("an assignment or nocorrect before {")
			}
			if name := args[0].Lit(); zshReserved[name] {
				reject("an assignment or nocorrect before " + name)
			}
		case *syntax.Assign:
			checkGroups(x.Value)
		case *syntax.Redirect:
			checkGroups(x.Word)
		case *syntax.WordIter:
			checkGroups(x.Items...)
			for _, name := range append([]*syntax.Lit{x.Name}, x.Names...) {
				if name != nil && !syntax.ValidName(name.Value) && strings.Trim(name.Value, "0123456789") != "" {
					reject("a loop over an invalid name")
				}
			}
		}
		return found == nil
	})
	return found
}

// barePrecommand returns the only word of a simple command, or "".
func barePrecommand(s *syntax.Stmt) string {
	call, ok := s.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Assigns) > 0 || len(call.Args) != 1 {
		return ""
	}
	return call.Args[0].Lit()
}

// globGroupRejected reports an unquoted shell operator, an empty group or an
// open quote inside a glob group, none of which zsh parses. Expansions are
// skipped: the walk parses them (globGroup).
func globGroupRejected(text string) bool {
	for i := 0; i < len(text); i++ {
		switch c := text[i]; c {
		case '\\':
			i++
		case '\'', '"', '`':
			end := closingQuote(text, i)
			if end < 0 {
				return true
			}
			i = end
		case '$':
			if i+1 < len(text) && (text[i+1] == '(' || text[i+1] == '{') {
				end := closingBracket(text, i+1)
				if end < 0 {
					return false // Not a form this scan can follow.
				}
				i = end
			}
		case ';', '&':
			return true
		case '(':
			if strings.HasPrefix(text[i+1:], ")") {
				return true
			}
		case '<', '>':
			if strings.HasPrefix(text[i+1:], "(") {
				end := closingBracket(text, i+1)
				if end < 0 {
					return false
				}
				i = end
				continue
			}
			// Otherwise only a numeric range such as <1-5> or <->.
			from := strings.TrimLeft(text[i+1:], "0123456789")
			to, ok := strings.CutPrefix(from, "-")
			to = strings.TrimLeft(to, "0123456789")
			if c == '>' || !ok || !strings.HasPrefix(to, ">") {
				return true
			}
			i = len(text) - len(to)
		}
	}
	return false
}

// closingQuote returns the index of the quote that closes the one at i, or -1.
func closingQuote(text string, i int) int {
	quote := text[i]
	escapes := quote != '\'' || i > 0 && text[i-1] == '$'
	for i++; i < len(text); i++ {
		switch {
		case text[i] == quote:
			return i
		case text[i] == '\\' && escapes:
			i++
		case quote == '"' && text[i] == '$' && i+1 < len(text) && (text[i+1] == '(' || text[i+1] == '{'):
			if i = closingBracket(text, i+1); i < 0 {
				return -1
			}
		}
	}
	return -1
}

// closingBracket returns the index that closes the parenthesis or brace at i,
// or -1.
func closingBracket(text string, i int) int {
	open := text[i]
	shut := byte(')')
	if open == '{' {
		shut = '}'
	}
	for depth := 0; i < len(text); i++ {
		switch text[i] {
		case open:
			depth++
		case shut:
			if depth--; depth == 0 {
				return i
			}
		case '\\':
			i++
		case '\'', '"', '`':
			if i = closingQuote(text, i); i < 0 {
				return -1
			}
		}
	}
	return -1
}

// checkBackquoteNesting denies a backquote substitution whose text holds an
// unescaped backquote. bash ends the substitution there even inside quotes,
// so `cat 'a`git push`b'` runs git push, while mvdan reads one substitution.
func checkBackquoteNesting(src string, file *syntax.File) *finding {
	if strings.Count(src, "`") < 3 {
		return nil
	}
	var found *finding
	syntax.Walk(file, func(n syntax.Node) bool {
		c, ok := n.(*syntax.CmdSubst)
		if found != nil || !ok || !c.Backquotes {
			return found == nil
		}
		l, r := int(c.Left.Offset()), int(c.Right.Offset())
		if l < 0 || r > len(src) || r <= l+1 {
			return true
		}
		inner := src[l+1 : r]
		for i := 0; i < len(inner); i++ {
			if inner[i] != '`' {
				continue
			}
			backslashes := 0
			for k := i - 1; k >= 0 && inner[k] == '\\'; k-- {
				backslashes++
			}
			if backslashes%2 == 0 {
				found = &finding{Rule: "backquote-nesting", Detail: "an unescaped backquote inside a backquote substitution, which the parser misreads"}
				return false
			}
		}
		return true
	})
	return found
}

// checkHeredocSubstitutions denies an unquoted heredoc whose body holds a
// substitution running past a line equal to the delimiter. bash and zsh end
// the body at that line; mvdan reads the substitution on, so the trees differ.
func checkHeredocSubstitutions(src string, file *syntax.File) *finding {
	var found *finding
	syntax.Walk(file, func(n syntax.Node) bool {
		r, ok := n.(*syntax.Redirect)
		if found != nil || !ok || !isHeredoc(r) || !heredocUnquoted(r) || r.Hdoc == nil {
			return found == nil
		}
		delim := r.Word.Lit()
		for _, part := range r.Hdoc.Parts {
			if _, lit := part.(*syntax.Lit); lit {
				continue
			}
			start, end := int(part.Pos().Offset()), int(part.End().Offset())
			if start < 0 || end > len(src) || start >= end {
				continue
			}
			for _, line := range strings.Split(src[start:end], "\n")[1:] {
				if r.Op == syntax.DashHdoc {
					line = strings.TrimLeft(line, "\t")
				}
				if line == delim {
					found = &finding{Rule: "heredoc-continuation", Detail: "a heredoc substitution past the delimiter line, which the parser misreads"}
					return false
				}
			}
		}
		return true
	})
	return found
}
