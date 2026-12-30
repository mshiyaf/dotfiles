package main

import (
	"regexp"
	"slices"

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

// oneFolder reports whether v, the value of a git option that names a folder, is
// exactly one word in every shell.
func (w *walker) oneFolder(v value) bool {
	if v.known || !v.multi || v.brace || v.array || v.glob || v.limited || v.word == nil {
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
			if w.settledValues(p) == nil {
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

// folderFromVariable reports a known folder with a variable in it, which
// push-guard.py denied (odd_quotes.go).
func folderFromVariable(v value) bool {
	return v.known && v.word != nil && slices.ContainsFunc(v.word.Parts, func(p syntax.WordPart) bool {
		_, ok := p.(*syntax.ParamExp)
		return ok
	})
}

// setBefore reports whether name has been assigned in this shell when the code at
// the offset runs. set says that it was before list. It only follows the plain
// constructs; settle has checked what the values are.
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
	case *syntax.DeclClause: // settle allows only export.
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
