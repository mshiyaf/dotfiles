package main

import (
	"path"
	"regexp"
	"slices"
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
			// $x [p]ush is push where a file has that name.
			if !a.known && a.pattern != "" && strings.ContainsRune("[?*", rune(a.pattern[0])) {
				if matches, err := path.Match(a.pattern, "push"); matches && err == nil {
					return &finding{Rule: "push", Detail: "a glob can be git's push"}
				}
			}
			if a.known && slices.Contains(shellNames, programName(a.text)) {
				w.inspection.oldDenial = w.inspection.oldDenial || emptyOption(args[i+1:])
			}
			if code := a.code(); (strings.ContainsAny(code, ";&|\n(`") || globProgram.MatchString(code)) && mentionsPush(code) {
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
			git := a.known && (a.text == "eval" || programName(a.text) == "git" || strings.HasPrefix(programName(a.text), "git-")) ||
				!a.known && a.text != "" && a.couldName("git") || anyInFolder(a)
			// An array can hold the push that the text mentions.
			if f.Rule == "push" || git || f.Rule == "array-command" && w.inspection.pushText {
				return f
			}
		}
		return nil
	})
}

// globProgram matches code such as 'g* push', which is no plain search pattern.
var globProgram = regexp.MustCompile(`^[^\s*?\[]*[*?\[]\S*\s`)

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
	if !a.known && a.couldName("git") && slices.ContainsFunc(args, splitsAgain) {
		return gitOptionFields() // In bash -c "gi? log $x", x can hold another command.
	}
	if !anyInFolder(a) {
		return nil
	}
	if a.multi || splitsAgain(a) {
		return &finding{Rule: "unknown-code", Detail: "an unquoted program name in a folder can split into a git push"}
	}
	if f := w.git(args, ctx, ctx.aliasDepth); f != nil {
		switch f.Rule {
		case "push", "git-unknown-subcommand", "git-option-fields", "word-limit":
			return f
		}
	}
	return nil
}

var shellNames = []string{"bash", "sh", "zsh", "dash", "ksh"}

// runsPush are the findings that count for text a shell only may read: a push, or
// a git command whose subcommand a variable or a glob supplies.
var runsPush = []string{"push", "git-unknown-subcommand", "git-option-fields"}

// unknownShell reads the here-strings and here-documents of a program that can be
// any shell, its arguments joined as eval joins them, and those of su. A
// here-document of a bare $x counts only for a push itself, since many other
// programs read one.
func (w *walker) unknownShell(a value, args []value, redirs []*syntax.Redirect, ctx gitContext) *finding {
	inFolder := anyInFolder(a)
	any := a.text == "" || inFolder || a.glob
	// An unquoted $x/bash can become any words, such as ssh h/bash.
	splits := (a.multi || splitsAgain(a)) && a.prefix == ""
	if !any && !splits {
		for _, name := range append([]string{"git", "git-push", "eval", "su"}, shellNames...) {
			w.inspection.inherited = w.inspection.inherited || a.couldName(name)
		}
	} else {
		w.inspection.inherited = true
	}
	// These are the programs whose arguments push-guard.py read as a shell's or eval's.
	asShell := !ctx.elsewhere && (a.text == "" || inFolder || slices.ContainsFunc(append([]string{"eval"}, shellNames...), a.couldName))
	w.inspection.oldDenial = w.inspection.oldDenial || asShell && emptyOption(args)
	ctx.elsewhere = !asShell
	ctx.shellText = true
	read := func(c *codeText, rules ...string) *finding {
		c.mentions = false
		for _, d := range []dialect{bash, zsh} {
			if f := w.checkCode(c, d, ctx); f != nil && slices.Contains(rules, f.Rule) {
				return f
			}
		}
		return nil
	}
	// push-guard.py did not read the here-document of a bare $x.
	readData := func(c *codeText, rules ...string) *finding {
		before := ctx.elsewhere
		ctx.elsewhere = true
		defer func() { ctx.elsewhere = before }()
		return read(c, rules...)
	}
	if any { // Otherwise possibleShell reads a name that can be a shell's.
		if f := w.unknownShellInput(redirs, inFolder, read, readData); f != nil {
			return f
		}
	}
	ctx.input = nil
	if any || a.couldName("su") {
		// su takes its -c after a user's name too.
		if f := w.su("su", args, nil, ctx, 0); f != nil && slices.Contains(runsPush, f.Rule) {
			return f
		}
	}
	if !any && !splits && !a.couldName("eval") {
		return nil
	}
	for i := range args {
		if !slices.ContainsFunc(args[i:], func(a value) bool { return strings.ContainsAny(a.code(), " \t\n;&|()<>'\"") }) {
			break
		}
		c := w.joinedCode(args[i:])
		w.inspection.oldDenial = w.inspection.oldDenial || asShell && quotesUnreadable(c.texts[0], 0)
		if f := read(c, runsPush...); f != nil {
			return f
		}
		if !inFolder {
			break // laterWords reads the rest.
		}
	}
	if !inFolder {
		return nil
	}
	// "$DIR/$tool" h $x can be ssh, and "$DIR/$tool" -c $x a shell.
	if slices.ContainsFunc(args[min(1, len(args)):], func(a value) bool { return !a.known }) {
		return &finding{Rule: "unknown-code", Detail: "a program with an unknown name can be a shell or ssh that runs an unknown argument"}
	}
	return nil
}

func (w *walker) unknownShellInput(redirs []*syntax.Redirect, inFolder bool, read, readData func(*codeText, ...string) *finding) *finding {
	for _, r := range redirs {
		var f *finding
		switch r.Op {
		case syntax.WordHdoc:
			for _, text := range w.redirectText(r) {
				w.inspection.oldDenial = w.inspection.oldDenial || quotesUnreadable(text, 0)
			}
			f = read(&codeText{texts: w.redirectText(r)}, runsPush...)
		case syntax.Hdoc, syntax.DashHdoc:
			rules := runsPush
			if !inFolder {
				rules, read = []string{"push"}, readData
			}
			f = read(&codeText{texts: w.redirectText(r)}, rules...)
		}
		if f != nil {
			return f
		}
	}
	return nil
}
