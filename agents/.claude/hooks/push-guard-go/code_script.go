package main

import (
	"path"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Script files that hold text of the same command.

// substCode checks the output of a process substitution read as a script.
func (w *walker) substCode(x *syntax.ProcSubst, d dialect, ctx gitContext) *finding {
	in := &codeInput{w: w, stmts: x.Stmts}
	if f := w.checkCode(in.content(), d, ctx); f != nil || w.ignoresInput(x, d) {
		return f
	}
	// The substitution can pass the input on, as in bash <(cat).
	return w.inputCode(d, ctx)
}

// neverReads holds commands that never read their input.
var neverReads = set(":", "true", "false", "echo", "printf", "exit", "return", "pwd")

// ignoresInput reports a substitution that prints one known script, when
// neither of them can read the input.
func (w *walker) ignoresInput(x *syntax.ProcSubst, d dialect) bool {
	if len(x.Stmts) != 1 || !w.neverReads(x.Stmts) {
		return false
	}
	args := make([]value, 0, 2)
	for _, word := range x.Stmts[0].Cmd.(*syntax.CallExpr).Args {
		args = append(args, evalWord(word))
	}
	texts := printedBy(args)
	for _, text := range texts {
		file, err := syntax.NewParser(syntax.Variant(d.lang())).Parse(strings.NewReader(text), "")
		if err != nil || !w.neverReads(file.Stmts) {
			return false
		}
	}
	return len(texts) > 0
}

// neverReads reports simple commands with known words, all from the list.
func (w *walker) neverReads(stmts []*syntax.Stmt) bool {
	for _, s := range stmts {
		call, ok := s.Cmd.(*syntax.CallExpr)
		if !ok || len(s.Redirs) > 0 || len(call.Assigns) > 0 || len(call.Args) == 0 {
			return false
		}
		for i, word := range call.Args {
			v := evalWord(word)
			if !v.known || i == 0 && (!neverReads[v.text] || w.functions != nil && len(w.functions.byName[v.text]) > 0) {
				return false
			}
		}
	}
	return true
}

// scriptArgument checks a script file name that stands for text in this
// command: a process substitution, or a descriptor such as /dev/stdin.
func (w *walker) scriptArgument(a value, d dialect, ctx gitContext) *finding {
	if x := wordProcSubst(a.word); x != nil {
		return w.substCode(x, d, ctx)
	}
	if a.known && descriptorPath(a.text) {
		return w.inputCode(d, ctx)
	}
	if !a.known && a.word != nil && len(w.callArgs) > 0 {
		// A function's own arguments, such as source "$1".
		if p, _ := wholeParameter(a.word); p != nil && paramIsPositional(p) {
			caller := *w
			caller.callArgs = nil
			for _, arg := range w.callArgs {
				if f := caller.scriptArgument(arg, d, ctx); f != nil {
					return f
				}
			}
		}
	}
	return nil
}

func descriptorPath(name string) bool {
	name = path.Clean(name)
	return name == "/dev/stdin" || strings.HasPrefix(name, "/dev/fd/") ||
		strings.HasPrefix(name, "/proc/") && strings.Contains(name, "/fd/")
}

// source reads the file argument of source or a dot command.
func (w *walker) source(args []value, ctx gitContext) *finding {
	for _, a := range args {
		if f := w.scriptArgument(a, w.dialect, ctx); f != nil {
			return f
		}
		// An unknown word may be empty, and options come first.
		if a.known && !strings.HasPrefix(a.text, "-") {
			return nil
		}
	}
	return nil
}

// startupFile reads the value of --rcfile or --init-file.
func (w *walker) startupFile(args []value, d dialect, ctx gitContext) *finding {
	for i, a := range args[:max(len(args)-1, 0)] {
		if a.known && (a.text == "--rcfile" || a.text == "--init-file") {
			if f := w.scriptArgument(args[i+1], d, ctx); f != nil {
				return f
			}
		}
	}
	return nil
}

// shellScript reads the operands of a shell that seems to run a script file.
func (w *walker) shellScript(args []value, d dialect, ctx gitContext) *finding {
	ctx.interactive = interactiveShell(args)
	if f := w.startupFile(args, d, ctx); f != nil {
		return f
	}
	for i, a := range args {
		if !a.known {
			if f := w.scriptArgument(a, d, ctx); f != nil || wordProcSubst(a.word) != nil {
				return f
			}
			// The word can be options, or vanish.
			if a.multi {
				return first(w.inputCode(d, ctx), w.shell(d, args[i+1:], nil, ctx, true))
			}
			if couldBeOption(a) {
				return w.inputCode(d, ctx)
			}
			return nil
		}
		if a.text == "--" || a.text == "-" {
			continue
		}
		if !strings.HasPrefix(a.text, "-") && !strings.HasPrefix(a.text, "+") {
			if i > 0 && takesShellValue(args[i-1]) {
				continue
			}
			return w.scriptArgument(a, d, ctx)
		}
		if !strings.HasPrefix(a.text, "--") && a.text[0] == '-' && strings.ContainsRune(a.text, 's') && !strings.ContainsAny(a.text, "oO") {
			return w.inputCode(d, ctx)
		}
	}
	return nil
}

// couldBeOption reports an unknown word that can be a shell option such as -s.
func couldBeOption(a value) bool {
	return !strings.Contains(a.text, "/") && (a.prefix == "" || a.prefix[0] == '-' || a.prefix[0] == '+')
}

func takesShellValue(option value) bool {
	t := option.text
	return option.known && (t == "--rcfile" || t == "--init-file" || t == "--emulate" ||
		len(t) > 1 && (t[0] == '-' || t[0] == '+') && t[1] != '-' && strings.ContainsRune("oO", rune(t[len(t)-1])))
}
