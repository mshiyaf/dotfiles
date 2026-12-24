package main

import (
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// In git -C $VAR log a shell can split $VAR, and VAR='. push' makes that a push.
// Whether it does depends on the shell and its options, and an inherited VAR can
// be an array. So the value is one folder only when the text itself gives VAR a
// value that no splitting or globbing changes, in this shell, before the use.

// plainFolder has no characters of the default IFS and none a glob uses. ~ is out
// too: it stands for a home folder the text does not show.
var plainFolder = regexp.MustCompile(`^[A-Za-z0-9_./@%+,:-]+$`)

// zshArrays are zsh's own array parameters, which expand to several words.
var zshArrays = set("argv", "path", "fpath", "cdpath", "manpath", "mailpath", "module_path", "fignore", "psvar",
	"watch", "pipestatus", "prompt", "histchars", "dirstack", "funcstack", "functrace", "funcfiletrace",
	"funcsourcetrace", "zsh_eval_context", "zsh_scheduled_events", "reswords", "dis_reswords", "patchars",
	"dis_patchars", "keymaps", "historywords", "match", "mbegin", "mend", "reply", "region_highlight", "signals",
	"compstate", "words", "errnos", "epochtime")

// optionWriters are the commands that can write a variable under a name the text
// does not show, or run code that does.
var optionWriters = set("setopt", "unsetopt", "emulate", "set", "eval", "source", ".", "trap", "alias", "autoload",
	"zmodload", "builtin", "command", "noglob", "nocorrect", "-", "read", "print", "printf", "zstyle", "zparseopts",
	"mapfile", "readarray", "getopts", "vared", "sched", "add-zsh-hook", "zle", "disable", "enable", "coproc")

// oneFolder reports whether v, the value of a git option that names a folder, is
// exactly one word in every shell.
func (w *walker) oneFolder(v value) bool {
	if w.depth != 0 || v.known || !v.multi || v.brace || v.array || v.glob || v.limited || v.word == nil {
		return false
	}
	found := false
	for _, part := range v.word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if !plainFolder.MatchString(p.Value) {
				return false
			}
		case *syntax.ParamExp:
			name := p.Param
			if !plainParameter(p) || name.Value == unknownFieldName || zshArrays[name.Value] || w.arrays[name.Value] ||
				!w.staysPlain(name.Value) || !setBefore(w.file.Stmts, name.Value, p.Pos().Offset(), false) {
				return false
			}
			found = true
		default:
			return false
		}
	}
	w.inspection.oldDenial = w.inspection.oldDenial || found
	return found
}

// setBefore reports whether name has been assigned in this shell when the code at
// the offset runs. set says that it was before list. It only follows the plain
// constructs; staysPlain has checked what the values are.
func setBefore(list []*syntax.Stmt, name string, at uint, set bool) bool {
	for _, s := range list {
		if s.Pos().Offset() > at {
			return false
		}
		if at < s.End().Offset() {
			return setInside(s, name, at, set)
		}
		set = set || assigns(s, name, false)
	}
	return false
}

func setInside(s *syntax.Stmt, name string, at uint, set bool) bool {
	in := func(list []*syntax.Stmt) bool {
		return len(list) > 0 && list[0].Pos().Offset() <= at && at < list[len(list)-1].End().Offset()
	}
	switch cmd := s.Cmd.(type) {
	case *syntax.BinaryCmd:
		if at < cmd.X.End().Offset() {
			return setInside(cmd.X, name, at, set)
		}
		if !isPipe(cmd) {
			set = set || assigns(cmd.X, name, cmd.Op == syntax.AndStmt)
		}
		return setInside(cmd.Y, name, at, set)
	case *syntax.Block:
		if in(cmd.Stmts) {
			return setBefore(cmd.Stmts, name, at, set)
		}
	case *syntax.Subshell:
		if in(cmd.Stmts) {
			return setBefore(cmd.Stmts, name, at, set)
		}
	case *syntax.ForClause:
		if in(cmd.Do) {
			loop, ok := cmd.Loop.(*syntax.WordIter)
			return setBefore(cmd.Do, name, at, set || ok && loop.Name != nil && loop.Name.Value == name)
		}
	case *syntax.IfClause:
		for c := cmd; c != nil; c = c.Else {
			if in(c.Then) {
				return setBefore(c.Then, name, at, set)
			}
		}
	}
	return set
}

// assigns reports whether s always sets name in this shell, or with succeeded
// whenever it succeeds.
func assigns(s *syntax.Stmt, name string, succeeded bool) bool {
	if s.Background || s.Coprocess || s.Negated || len(s.Redirs) > 0 {
		return false
	}
	var list []*syntax.Assign
	switch cmd := s.Cmd.(type) {
	case *syntax.CallExpr:
		if len(cmd.Args) == 0 {
			list = cmd.Assigns
		}
	case *syntax.DeclClause: // staysPlain allows only export.
		list = cmd.Args
	case *syntax.BinaryCmd:
		return !isPipe(cmd) && (assigns(cmd.X, name, false) ||
			succeeded && cmd.Op == syntax.AndStmt && (assigns(cmd.X, name, true) || assigns(cmd.Y, name, true)))
	}
	for _, a := range list {
		if a.Name != nil && a.Name.Value == name && !a.Naked {
			return true
		}
	}
	return false
}

// plainParameter is $NAME or ${NAME} without flags, subscripts or operators.
func plainParameter(p *syntax.ParamExp) bool {
	return p.Param != nil && isAssignment(p.Param.Value+"=") && p.Flags == nil && p.NestedParam == nil &&
		!p.Excl && !p.Length && !p.Width && !p.IsSet &&
		p.Split == syntax.OptUnset && p.GlobSubst == syntax.OptUnset && p.RcExpand == syntax.OptUnset &&
		p.Index == nil && len(p.Subscripts) == 0 && len(p.Modifiers) == 0 &&
		p.Slice == nil && p.Repl == nil && p.Names == 0 && p.Exp == nil
}

// staysPlain reports whether name can only hold plain folders that the text shows,
// once it is assigned. Every place the text has the name must be a plain
// expansion, an assignment of such a value or a loop over such values.
func (w *walker) staysPlain(name string) bool {
	plain := func(word *syntax.Word) bool {
		v := evalWord(word)
		return word != nil && v.known && plainFolder.MatchString(v.text)
	}
	ok, seen := true, 0
	syntax.Walk(w.file, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.ParamExp:
			if n.Param != nil && n.Param.Value == name && plainParameter(n) {
				seen++
			}
		case *syntax.Assign:
			if n.Name == nil {
				break
			}
			if n.Name.Value == name && n.Array == nil && n.Index == nil && !n.Append && !n.Naked && plain(n.Value) {
				seen++
			}
		case *syntax.WordIter:
			if n.Name != nil && n.Name.Value == name {
				ok = len(n.Items) > 0 && !slices.ContainsFunc(n.Items, func(word *syntax.Word) bool { return !plain(word) })
				seen++
			}
		case *syntax.DeclClause:
			ok = ok && n.Variant != nil && n.Variant.Value == "export"
		case *syntax.CallExpr:
			if len(n.Args) == 0 {
				break
			}
			// A word such as $x or "set"opt can be any of these commands.
			program := n.Args[0].Lit()
			ok = ok && program != "" && !strings.ContainsAny(program, "\\*?[{~=") && !optionWriters[program]
		}
		return ok
	})
	return ok && seen == countWord(w.fileText, name) && countWord(w.fileText, "IFS") == 0
}

// countWord counts name in text where it is not part of a longer name.
func countWord(text, name string) int {
	inName := func(i int) bool {
		return i >= 0 && i < len(text) && (text[i] == '_' || asciiLetter(text[i]) || text[i] >= '0' && text[i] <= '9')
	}
	count := 0
	for i := 0; ; {
		at := strings.Index(text[i:], name)
		if at < 0 {
			return count
		}
		at += i
		if !inName(at-1) && !inName(at+len(name)) {
			count++
		}
		i = at + len(name)
	}
}
