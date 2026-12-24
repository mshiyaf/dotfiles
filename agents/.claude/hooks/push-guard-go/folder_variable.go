package main

import (
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// zsh does not split an unquoted $VAR into words, so in git -C $VAR log the
// value of -C is one folder, or nothing when $VAR is empty. bash splits it, and
// VAR='. push' makes that a push. Only the text the agent's own zsh runs is
// read the zsh way (reading.ownZsh, depth 0), and only when nothing in it
// can turn splitting on or make the variable an array.

var plainFolderText = regexp.MustCompile(`^[A-Za-z0-9_./@%+,-]*$`)

// zshArrays are zsh's own array parameters, which expand to several words.
var zshArrays = set("argv", "path", "fpath", "cdpath", "manpath", "mailpath", "module_path", "fignore", "psvar",
	"watch", "pipestatus", "prompt", "histchars", "dirstack", "funcstack", "functrace", "funcfiletrace",
	"funcsourcetrace", "zsh_eval_context", "zsh_scheduled_events", "reswords", "dis_reswords", "patchars",
	"dis_patchars", "keymaps", "historywords", "match", "mbegin", "mend", "reply", "region_highlight", "signals",
	"compstate", "words", "errnos", "epochtime")

// optionWriters are the commands that can change zsh's options, run code that
// does, or fill an array under a name the text does not show.
var optionWriters = set("setopt", "unsetopt", "emulate", "set", "eval", "source", ".", "trap", "alias", "autoload",
	"zmodload", "builtin", "command", "noglob", "nocorrect", "-", "read", "print", "printf", "zstyle", "zparseopts",
	"mapfile", "readarray", "getopts", "vared", "sched", "add-zsh-hook", "zle", "disable", "enable", "coproc")

// oneFolder reports whether v, the value of a git option that names a folder, is
// at most one word in the agent's zsh, and whether it can be no word at all.
func (w *walker) oneFolder(v value) (one, empty bool) {
	if !w.ownZsh || w.depth != 0 || v.known || !v.multi || v.brace || v.array || v.glob || v.limited || v.word == nil {
		return false, false
	}
	empty = true
	var names []string
	for _, part := range v.word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if !plainFolderText.MatchString(p.Value) {
				return false, false
			}
			empty = empty && p.Value == ""
		case *syntax.ParamExp:
			if !plainParameter(p) || p.Param.Value == unknownFieldName || zshArrays[p.Param.Value] || w.arrays[p.Param.Value] {
				return false, false
			}
			names = append(names, p.Param.Value)
		default:
			return false, false
		}
	}
	for _, name := range names {
		if !w.staysScalar(name) {
			return false, false
		}
	}
	return len(names) > 0, empty
}

// plainParameter is $NAME or ${NAME} without flags, subscripts or operators.
func plainParameter(p *syntax.ParamExp) bool {
	return p.Param != nil && isAssignment(p.Param.Value+"=") && p.Flags == nil && p.NestedParam == nil &&
		!p.Excl && !p.Length && !p.Width && !p.IsSet &&
		p.Split == syntax.OptUnset && p.GlobSubst == syntax.OptUnset && p.RcExpand == syntax.OptUnset &&
		p.Index == nil && len(p.Subscripts) == 0 && len(p.Modifiers) == 0 &&
		p.Slice == nil && p.Repl == nil && p.Names == 0 && p.Exp == nil
}

// staysScalar reports whether name can only hold one string, and zsh's options
// stay as they are, in the text of this walk. Every place the text has the name
// must be a plain expansion, a plain assignment or a loop over it.
func (w *walker) staysScalar(name string) bool {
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
			if n.Name.Value == "options" {
				ok = false
			}
			if n.Name.Value == name && n.Array == nil && n.Index == nil && !n.Append && !n.Naked {
				seen++
			}
		case *syntax.WordIter:
			if n.Name != nil && n.Name.Value == name {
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
	return ok && seen == countWord(w.fileText, name)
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
