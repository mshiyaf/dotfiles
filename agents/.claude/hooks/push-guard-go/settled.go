package main

import (
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// A settled variable can only hold plain folders that the text itself shows, from
// its first assignment on. Then $VAR is exactly one word, and one of those folders,
// in every shell.
//
// settle starts with every variable the text assigns and takes out each one that
// breaks a rule, until none does. The rules may use the variables that are still
// in: the first command to break one would have to come before all the others.
//
//   - No command can write a variable under a name the text does not show, or run
//     code that does (changesUnseen).
//   - Every value is plain text, or a folder made of settled variables.
//   - Every other place with the name only reads it, or is data: an argument of a
//     program or the text of a here-document.

const maxSettledValues = 16

// unseenWriters can write a variable under a name the text does not show, or run
// code that does. set, read, print and printf are harmless in their plain forms.
var unseenWriters = set("setopt", "unsetopt", "shopt", "emulate", "eval", "source", ".", "trap", "alias", "autoload",
	"zmodload", "builtin", "command", "noglob", "nocorrect", "-", "zstyle", "zparseopts",
	"mapfile", "readarray", "getopts", "vared", "sched", "add-zsh-hook", "zle", "disable", "enable", "coproc", "fc", "r", "bind",
	"complete", "compgen")

// namedWriters are the other builtins that write or remove a variable, or run
// code. The name can be in any of their words.
var namedWriters = set("unset", "let", "float", "integer", "declare", "typeset", "local", "readonly", "private", "export",
	"zformat", "zregexparse", "compadd", "comparguments", "compdescribe", "compfiles", "compgroups", "compquote",
	"compset", "comptags", "comptry", "compvalues", "compcall", "compctl", "zcompile", "bindkey", "unfunction", "functions",
	"unhash", "unalias", "limit", "wait", "echoti", "echotc", "getln", "hash", "rehash", "caller", "compopt", "test", "[")

// shellWritten are the variables that a shell itself writes.
var shellWritten = set("PWD", "OLDPWD", "REPLY", "MATCH", "MBEGIN", "MEND", "OPTARG", "OPTIND", "BASH_COMMAND", "_",
	"DIRSTACK", "USERNAME", "HOME", "PATH", "SHELLOPTS", "BASHOPTS", "BASH_REMATCH", "MAPFILE", "PIPESTATUS", "COPROC")

// codeTables are zsh's arrays whose elements are code or options.
var codeTables = set("functions", "dis_functions", "aliases", "dis_aliases", "galiases", "dis_galiases", "saliases",
	"dis_saliases", "options", "BASH_ALIASES")

var setFlags = regexp.MustCompile(`^[-+][eux]+$`)
var setNames = set("pipefail", "errexit", "nounset", "xtrace")

type settler struct {
	w      *walker
	values map[string][]string // the variables that are still in
	// strings can be read as code or as names somewhere, so a name in a string counts.
	stringsRun bool
}

// settledValues are the values p can have, or nil when it can have others too.
func (w *walker) settledValues(p *syntax.ParamExp) []string {
	if w.depth != 0 || w.file == nil || w.settled == nil {
		return nil
	}
	if *w.settled == nil {
		*w.settled = w.settle()
	}
	return (*w.settled)[p]
}

// settle returns the values of every expansion in the text of a settled variable
// that is set by then.
func (w *walker) settle() map[*syntax.ParamExp][]string {
	uses := map[*syntax.ParamExp][]string{}
	s := &settler{w: w, values: map[string][]string{}}
	syntax.Walk(w.file, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.Assign:
			if n.Name != nil {
				s.values[n.Name.Value] = nil
			}
		case *syntax.WordIter:
			if n.Name != nil {
				s.values[n.Name.Value] = nil
			}
		case *syntax.ParamExp:
			// In the text of a variable, ${(e)x}, ${~x} and ${x@P} find code, and
			// ${(P)x} finds a name.
			s.stringsRun = s.stringsRun || n.Flags != nil && strings.ContainsAny(n.Flags.Value, "eP%") ||
				n.GlobSubst != syntax.OptUnset || n.Excl || n.Exp != nil && n.Exp.Op == syntax.OtherParamOps
		}
		return true
	})
	for name := range s.values {
		if name == unknownFieldName || zshArrays[name] || shellWritten[name] || w.arrays[name] {
			delete(s.values, name)
		}
	}
	if len(s.values) == 0 || countWord(w.fileText, "IFS") > 0 {
		return uses
	}
	for {
		s.findValues()
		if len(s.values) == 0 || s.changesUnseen() {
			return uses
		}
		before := len(s.values)
		s.checkMentions()
		if len(s.values) == before {
			break
		}
	}
	syntax.Walk(w.file, func(n syntax.Node) bool {
		if p, ok := n.(*syntax.ParamExp); ok {
			if values := s.param(p); values != nil {
				uses[p] = values
			}
		}
		return true
	})
	return uses
}

// param are the values of $NAME or ${NAME} when NAME is still in and set by then.
func (s *settler) param(p *syntax.ParamExp) []string {
	if !plainParameter(p) {
		return nil
	}
	values := s.values[p.Param.Value]
	if values == nil || !setBefore(s.w.file.Stmts, p.Param.Value, p.Pos().Offset(), false) {
		return nil
	}
	return values
}

// findValues works out the values of every variable, and takes out those with a
// value that is not plain. A value can use other variables, also in a circle, so
// it goes on until no value is new.
func (s *settler) findValues() {
	for name := range s.values {
		s.values[name] = []string{}
	}
	bad := map[string]bool{}
	for grew := true; grew; {
		grew = false
		add := func(name string, word *syntax.Word) {
			if _, in := s.values[name]; !in {
				return
			}
			texts, ok := s.folder(word)
			if !ok {
				bad[name] = true
			}
			for _, text := range texts {
				if !slices.Contains(s.values[name], text) {
					s.values[name] = append(s.values[name], text)
					grew = true
				}
			}
			if len(s.values[name]) > maxSettledValues {
				bad[name] = true
			}
		}
		syntax.Walk(s.w.file, func(n syntax.Node) bool {
			switch n := n.(type) {
			case *syntax.Assign:
				if n.Name == nil {
					break
				}
				if n.Naked && n.Value == nil {
					break // export NAME
				}
				if n.Array != nil || n.Index != nil || n.Append || n.Naked {
					bad[n.Name.Value] = true
					break
				}
				add(n.Name.Value, n.Value)
			case *syntax.WordIter:
				if n.Name == nil {
					break
				}
				if len(n.Items) == 0 || len(n.Names) > 1 {
					bad[n.Name.Value] = true
				}
				for _, item := range n.Items {
					add(n.Name.Value, item)
				}
			}
			return true
		})
		removed := false
		for name := range bad {
			if _, in := s.values[name]; in {
				delete(s.values, name)
				removed = true
			}
		}
		clear(bad)
		if removed {
			grew = true
			// What used the values of a variable that is out is worked out again.
			for name := range s.values {
				s.values[name] = []string{}
			}
		}
	}
	for name, values := range s.values {
		if len(values) == 0 {
			delete(s.values, name)
		}
	}
}

// folder returns the texts a word can be, when all of them are plain.
func (s *settler) folder(word *syntax.Word) ([]string, bool) {
	if word == nil {
		return nil, false
	}
	texts := []string{""}
	var add func(parts []syntax.WordPart) bool
	add = func(parts []syntax.WordPart) bool {
		for i, part := range parts {
			var alts []string
			switch p := part.(type) {
			case *syntax.Lit:
				if !plainFolder.MatchString(p.Value) || i > 0 && modifies(parts[i-1], p) {
					return false
				}
				alts = []string{p.Value}
			case *syntax.SglQuoted:
				if p.Dollar || p.Value != "" && !plainFolder.MatchString(p.Value) {
					return false
				}
				alts = []string{p.Value}
			case *syntax.DblQuoted:
				if p.Dollar || !add(p.Parts) {
					return false
				}
				continue
			case *syntax.ParamExp:
				if !plainParameter(p) || !setBefore(s.w.file.Stmts, p.Param.Value, p.Pos().Offset(), false) {
					return false
				}
				values, in := s.values[p.Param.Value]
				if !in {
					return false
				}
				alts = values // Still empty in the first round.
			default:
				return false
			}
			var next []string
			for _, text := range texts {
				for _, alt := range alts {
					next = append(next, text+alt)
				}
			}
			if texts = next; len(texts) > maxSettledValues {
				return false
			}
		}
		return true
	}
	if !add(word.Parts) || slices.Contains(texts, "") {
		return nil, false
	}
	return texts, true
}

// modifies reports text such as :t after $x, which zsh can take for a modifier.
func modifies(before syntax.WordPart, lit *syntax.Lit) bool {
	p, ok := before.(*syntax.ParamExp)
	return ok && p.Short && (strings.HasPrefix(lit.Value, ":") || strings.HasPrefix(lit.Value, "["))
}

// changesUnseen reports a command that can write any variable or change how the
// shell reads one.
func (s *settler) changesUnseen() bool {
	unseen := false
	syntax.Walk(s.w.file, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.DeclClause:
			unseen = unseen || n.Variant == nil || n.Variant.Value != "export" ||
				slices.ContainsFunc(n.Args, func(a *syntax.Assign) bool { return a.Name == nil && a.Value != nil && !evalWord(a.Value).known })
		case *syntax.Assign:
			unseen = unseen || n.Name != nil && codeTables[n.Name.Value]
		case *syntax.CallExpr:
			unseen = unseen || len(n.Args) > 0 && !s.harmless(n.Args)
		}
		return !unseen
	})
	return unseen
}

func (s *settler) harmless(args []*syntax.Word) bool {
	program := args[0].Lit()
	if program == "" {
		return s.isPath(args[0])
	}
	if program == "[" {
		return true
	}
	if strings.ContainsAny(strings.TrimPrefix(program, "~/"), "\\*?[{~=(") || unseenWriters[program] {
		return false
	}
	literal := func(list []*syntax.Word) bool {
		return !slices.ContainsFunc(list, func(x *syntax.Word) bool { return !evalWord(x).known })
	}
	args = args[1:]
	switch program {
	case "set":
		for i, arg := range args {
			text := arg.Lit()
			if !setFlags.MatchString(text) && text != "-o" && text != "-euo" && !(i > 0 && setNames[text]) {
				return false
			}
		}
		return len(args) > 0
	case "print", "printf":
		// Both write a variable with -v, and print has more such options.
		if len(args) == 0 {
			return true
		}
		format := evalWord(args[0])
		return format.known && !strings.HasPrefix(format.text, "-")
	case "read":
		return literal(args)
	case "test":
		return true
	}
	return !namedWriters[program] || literal(args)
}

// isPath reports a program word that holds a slash whatever its variables are. The
// shell runs a file for it, never a builtin.
func (s *settler) isPath(word *syntax.Word) bool {
	slash := false
	for _, part := range word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if strings.ContainsAny(p.Value, "\\*?[{~=(") {
				return false
			}
			slash = slash || strings.Contains(p.Value, "/")
		case *syntax.DblQuoted:
			for _, inner := range p.Parts {
				switch q := inner.(type) {
				case *syntax.Lit:
					slash = slash || strings.Contains(q.Value, "/")
				case *syntax.ParamExp:
					if !plainParameter(q) {
						return false
					}
				default:
					return false
				}
			}
		case *syntax.ParamExp:
			values := s.param(p)
			if values == nil {
				return false // It can split, and its first word can be eval.
			}
			slash = slash || !slices.ContainsFunc(values, func(v string) bool { return !strings.Contains(v, "/") })
		default:
			return false
		}
	}
	return slash
}

// checkMentions takes out every variable whose name is in the text at a place
// that is not known to leave it alone.
func (s *settler) checkMentions() {
	fine := map[uint]bool{} // the offsets of the names that are
	text := s.w.fileText
	data := func(node syntax.Node) {
		if s.stringsRun || node == nil {
			return
		}
		from, to := node.Pos().Offset(), min(node.End().Offset(), uint(len(text)))
		for name := range s.values {
			for _, at := range wordPlaces(text, name) {
				// ${NAME::=x} in a string is code for some builtins.
				if at >= from && at < to && !inBraces(text[from:at]) {
					fine[at] = true
				}
			}
		}
	}
	word := func(x *syntax.Word) {
		if x == nil {
			return
		}
		for _, part := range x.Parts {
			// zsh runs the code in *(e:'code':).
			if lit, ok := part.(*syntax.Lit); ok && strings.Contains(lit.Value, "(") {
				return
			}
		}
		for _, part := range x.Parts {
			switch p := part.(type) {
			case *syntax.Lit, *syntax.SglQuoted:
				data(p)
			case *syntax.DblQuoted:
				for _, inner := range p.Parts {
					if lit, ok := inner.(*syntax.Lit); ok {
						data(lit)
					}
				}
			}
		}
	}
	syntax.Walk(s.w.file, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.ParamExp:
			if n.Param != nil && plainParameter(n) {
				fine[n.Param.Pos().Offset()] = true
			}
		case *syntax.Assign:
			if n.Name != nil {
				fine[n.Name.Pos().Offset()] = true // findValues has read it.
			}
			if !n.Naked {
				word(n.Value)
			}
		case *syntax.WordIter:
			if n.Name != nil {
				fine[n.Name.Pos().Offset()] = true
			}
			for _, item := range n.Items {
				word(item)
			}
		case *syntax.Redirect:
			if n.Hdoc == nil {
				word(n.Word)
				break
			}
			for _, part := range n.Hdoc.Parts {
				if lit, ok := part.(*syntax.Lit); ok {
					data(lit)
				}
			}
		case *syntax.CallExpr:
			if len(n.Args) == 0 {
				break
			}
			program := n.Args[0].Lit()
			if program == "read" || program == "set" || namedWriters[program] {
				break
			}
			for _, arg := range n.Args[1:] {
				word(arg)
			}
		}
		return true
	})
	for name := range s.values {
		for _, at := range wordPlaces(text, name) {
			if !fine[at] {
				delete(s.values, name)
				break
			}
		}
	}
}

// inBraces reports whether text ends inside ${...}.
func inBraces(text string) bool {
	open := strings.LastIndex(text, "${")
	return open >= 0 && !strings.Contains(text[open:], "}")
}

// wordPlaces finds name in text where it is not part of a longer name.
func wordPlaces(text, name string) []uint {
	inName := func(i int) bool {
		return i >= 0 && i < len(text) && (text[i] == '_' || asciiLetter(text[i]) || text[i] >= '0' && text[i] <= '9')
	}
	var places []uint
	for i := 0; ; {
		at := strings.Index(text[i:], name)
		if at < 0 {
			return places
		}
		at += i
		if !inName(at-1) && !inName(at+len(name)) {
			places = append(places, uint(at))
		}
		i = at + len(name)
	}
}

func countWord(text, name string) int { return len(wordPlaces(text, name)) }
