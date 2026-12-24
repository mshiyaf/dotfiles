package main

import (
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// A command whose program is an expansion, such as $x or "$DIR/$tool". The
// older readings take the next word as the command, in case the expansion is
// empty or a plain wrapper. These readings belong to the inference reading.

// laterWords reads every later word as the start of the command, because the
// program can be ssh, sudo or another wrapper with options and operands of its
// own. A finding counts when it is a push, or when the word names git: an
// argument such as "$x" is no evidence of anything else.
//
// The program can also hand a word to a shell, as ssh does with 'cd r && git
// push'. A word with more than one command in it is read as code; a lone
// 'git push' can as well be a search pattern or a message, and stays allowed.
func (w *walker) laterWords(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if w.laterRead {
		return nil // An enclosing call already reads each of these words.
	}
	child := *w
	child.laterRead = true
	return child.apart(func(w *walker) *finding {
		for i, a := range args {
			if code := a.code(); strings.ContainsAny(code, ";&|\n(`") && mentionsPush(code) {
				c := &codeText{texts: []string{code}}
				if f := first(w.checkCode(c, bash, ctx), w.checkCode(c, zsh, ctx)); f != nil && f.Rule == "push" {
					return f
				}
			}
			// ssh joins its words into one line for the remote shell.
			if a.known && a.text != "" && !strings.ContainsAny(a.text, " \t\n") {
				if f := w.remoteCode(args[i:], ctx); f != nil && f.Rule == "push" {
					return f
				}
			}
			f := w.callWithContext(args[i:], redirs, ctx, depth+1)
			if f == nil {
				continue
			}
			git := a.known && (programName(a.text) == "git" || strings.HasPrefix(programName(a.text), "git-")) ||
				!a.known && a.text != "" && a.couldName("git") || anyInFolder(a)
			// An array can hold the push that the text mentions.
			if f.Rule == "push" || git || f.Rule == "array-command" && w.inspection.pushText {
				return f
			}
		}
		return nil
	})
}

// anyInFolder reports a program whose folder is known to be there but whose name
// is not, as in "$DIR/$tool". It can be git.
func anyInFolder(a value) bool {
	return !a.known && a.suffix == "" && strings.HasSuffix(a.text, "/")
}

// unknownInFolder reads the arguments of such a program as those of git. A word
// that can be git's push counts, but not an unknown alias such as x, or every
// script that runs "$VENV/bin/$tool" x would ask. A bare $x push stays allowed,
// since nothing in it says a program of the shell's PATH such as git is meant.
func (w *walker) unknownInFolder(a value, args []value, ctx gitContext) *finding {
	if !anyInFolder(a) {
		return nil
	}
	if f := w.git(args, ctx, ctx.aliasDepth); f != nil {
		switch f.Rule {
		case "push", "git-unknown-subcommand", "git-option-fields", "word-limit":
			return f
		}
	}
	return nil
}
