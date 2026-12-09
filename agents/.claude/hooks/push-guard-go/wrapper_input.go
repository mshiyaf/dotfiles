package main

import (
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

func isPipe(cmd *syntax.BinaryCmd) bool {
	return cmd.Op == syntax.Pipe || cmd.Op == syntax.PipeAll
}

// pipelineOutput recognizes simple literal producers. Everything else,
// including output that might be redirected, leaves the input unknown.
func pipelineOutput(stmt *syntax.Stmt) value {
	if len(stmt.Redirs) > 0 {
		return value{}
	}
	if cmd, ok := stmt.Cmd.(*syntax.BinaryCmd); ok && isPipe(cmd) {
		return pipelineOutput(cmd.Y)
	}
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 {
		return value{}
	}
	parts := make([]string, 0, len(call.Args))
	for _, word := range call.Args {
		v := evalWord(word)
		if !v.known {
			return value{}
		}
		parts = append(parts, v.text)
	}
	switch parts[0] {
	case "echo":
		args := parts[1:]
		if strings.Contains(strings.Join(args, ""), "\\") ||
			len(args) > 0 && (args[0] == "-n" || args[0] == "-e" || args[0] == "-E") {
			return value{}
		}
		return knownValue(strings.Join(args, " ") + "\n")
	case "printf":
		if len(parts) < 2 {
			return value{}
		}
		switch format := parts[1]; format {
		case "%s":
			return knownValue(strings.Join(parts[2:], ""))
		case `%s\n`:
			return knownValue(strings.Join(parts[2:], "\n") + "\n")
		default:
			if !strings.ContainsAny(strings.ReplaceAll(format, `\n`, ""), "%\\") &&
				!strings.HasPrefix(format, "-") {
				return knownValue(strings.ReplaceAll(format, `\n`, "\n"))
			}
		}
	}
	return value{}
}

var xargsInputOptions = set(
	"a", "d", "E", "L", "n", "s", "arg-file", "delimiter", "eof", "max-lines", "max-args", "max-chars",
)
var parallelInputOptions = set(
	"a", "C", "d", "E", "I", "J", "arg-file", "argfile", "delimiter", "col-sep", "colsep",
)
var parallelInputs = set(":::", ":::+", "::::", "::::+")

func unknownInput() value { return value{multi: true, array: true} }

func (w *walker) xargs(child []value, invocation wrapperInvocation, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if len(child) == 0 {
		return nil // The default executable is echo.
	}
	args := append([]value(nil), child...)
	if replacement := invocation.replace; replacement != nil {
		for i, arg := range args {
			if !replacement.known || !arg.known || strings.Contains(arg.text, replacement.text) {
				args[i] = unknownInput()
			}
		}
	} else if !invocation.inputUnknown && w.stdin.known && !strings.ContainsAny(w.stdin.text, "\x00\r\v\f'\"\\") {
		for _, field := range strings.FieldsFunc(w.stdin.text, func(r rune) bool {
			return r == ' ' || r == '\t' || r == '\n'
		}) {
			args = append(args, knownValue(field))
		}
	} else {
		args = append(args, unknownInput())
	}
	return w.callWithContext(args, redirs, ctx, depth+1)
}

func (w *walker) parallel(args []value, invocation wrapperInvocation, ctx gitContext) *finding {
	// Jobs may run in another directory or on another host.
	ctx.shellChanged = true
	end := parallelInputStart(args)
	template, inputs := args[:end], args[end:]
	if len(template) == 0 {
		return nil
	}
	choices := [][]value{nil}
	if invocation.inputUnknown {
		choices = [][]value{{unknownInput()}}
	} else if len(inputs) == 0 {
		if !w.stdin.known {
			choices = [][]value{{unknownInput()}}
		} else {
			for line := range strings.SplitSeq(strings.TrimSuffix(w.stdin.text, "\n"), "\n") {
				if len(choices) == maxFieldChoices {
					choices = [][]value{{unknownInput()}}
					break
				}
				choices = append(choices, []value{knownValue(line)})
			}
		}
	} else {
		for len(inputs) > 0 {
			n := parallelInputStart(inputs[1:]) + 1
			group := [][]value{{unknownInput()}}
			if !strings.HasPrefix(inputs[0].text, "::::") && n > 1 && n <= maxFieldChoices {
				group = group[:0]
				for _, item := range inputs[1:n] {
					group = append(group, []value{item})
				}
			}
			if len(choices)*len(group) > maxFieldChoices {
				choices = [][]value{{unknownInput()}}
				break
			}
			choices = joinFields(choices, group)
			inputs = inputs[n:]
		}
	}
	for _, job := range choices {
		if f := w.wrapperCodeWithArgs(template, job, ctx); f != nil {
			return f
		}
	}
	return nil
}

func parallelInputStart(args []value) int {
	for i, arg := range args {
		if arg.known && parallelInputs[arg.text] {
			return i
		}
	}
	return len(args)
}
