package main

import "mvdan.cc/sh/v3/syntax"

// Only a standalone eval can use this exception. Other statements in the
// payload could redefine the producer or change its resolution or settings.
func shellInitEval(stmt *syntax.Stmt) *syntax.CallExpr {
	call := plainCall(stmt)
	if call == nil || len(call.Args) != 2 || call.Args[0].Lit() != "eval" {
		return nil
	}
	word := call.Args[1]
	if len(word.Parts) != 1 {
		return nil
	}
	quote, ok := word.Parts[0].(*syntax.DblQuoted)
	if !ok || len(quote.Parts) != 1 {
		return nil
	}
	sub, ok := quote.Parts[0].(*syntax.CmdSubst)
	if !ok || sub.Backquotes || sub.TempFile || sub.ReplyVar || len(sub.Stmts) != 1 {
		return nil
	}
	producer := plainCall(sub.Stmts[0])
	if producer == nil {
		return nil
	}
	var args []string
	for _, word := range producer.Args {
		v := evalWord(word)
		if !v.known {
			return nil
		}
		args = append(args, v.text)
	}
	if !shellInitCommand(args) {
		return nil
	}
	return call
}

func plainCall(stmt *syntax.Stmt) *syntax.CallExpr {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Assigns) != 0 || len(stmt.Redirs) != 0 ||
		stmt.Background || stmt.Coprocess || stmt.Negated {
		return nil
	}
	return call
}

func shellInitCommand(args []string) bool {
	if len(args) < 2 {
		return false
	}
	shell := args[len(args)-1]
	bourneShell := shell == "bash" || shell == "zsh"
	switch args[0] {
	case "ssh-agent":
		return len(args) == 2 && args[1] == "-s"
	case "direnv":
		return len(args) == 3 && args[1] == "hook" && bourneShell
	case "mise":
		return len(args) == 3 && args[1] == "activate" && bourneShell
	case "starship":
		return len(args) == 3 && args[1] == "init" && bourneShell
	case "pyenv", "rbenv":
		return (len(args) == 3 || len(args) == 4 && bourneShell) &&
			args[1] == "init" && args[2] == "-"
	}
	return false
}
