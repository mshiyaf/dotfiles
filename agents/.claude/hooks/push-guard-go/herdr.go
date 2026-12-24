package main

import (
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Options of hc run and hc exec that take a value.
var herdrOptions = wrapper{long: set("name", "cwd", "on", "label", "parent", "timeout", "env")}

// herdr reads hc run and hc exec (Herdr Core), which start a program here or on
// another machine. hc run hands a single argument to a shell; hc exec never
// uses one. What hc send types into a terminal is text, not read here.
//
// Its tasks for coding agents are full of variables and of the word push, so
// only findings about git count, not those about a command that is unknown.
func (w *walker) herdr(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	f := w.herdrCommand(args, redirs, ctx, depth)
	if f != nil && f.Rule != "push" && f.Rule != "code-mentions-push" && !strings.HasPrefix(f.Rule, "git-") {
		return nil
	}
	return f
}

func (w *walker) herdrCommand(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	for len(args) > 0 && strings.HasPrefix(args[0].prefix, "-") {
		args = args[1:]
	}
	if len(args) == 0 || !args[0].known || args[0].text != "run" && args[0].text != "exec" {
		return nil
	}
	shell := args[0].text == "run"
	args = args[1:]
	// --on, --cwd and --env change where Git finds its aliases.
	ctx.uncertain = true
	ctx.elsewhere = true
	i := 0
	for ; i < len(args); i++ {
		a := args[i]
		if !a.known {
			// It can be options, the program or the code.
			break
		}
		if a.text == "--" {
			i++
			break
		}
		if !strings.HasPrefix(a.text, "-") {
			break
		}
		if takesWrapperValue(a.text, herdrOptions) {
			if i++; i < len(args) && (args[i].multi || args[i].brace) {
				break // Its later fields can be the command.
			}
		}
	}
	if i >= len(args) {
		return nil
	}
	child := args[i:]
	// An unquoted unknown word before the last can be options, or nothing.
	if last := child[len(child)-1]; shell && (len(child) == 1 || child[0].multi) {
		if len(child) == 1 {
			return w.herdrLine(last, ctx)
		}
		// Most often it is a task for an agent, so only what parses counts.
		c := w.valueCode(last)
		c.mentions = false
		if f := first(w.checkCode(c, bash, ctx), w.checkCode(c, zsh, ctx)); f != nil {
			return f
		}
	}
	return w.callWithContext(child, redirs, ctx, depth+1)
}

// herdrLine reads the command line hc run gives to the user's shell.
func (w *walker) herdrLine(line value, ctx gitContext) *finding {
	c := w.valueCode(line)
	c.mentions = c.mentions && strings.Contains(c.texts[0], "git")
	return first(w.laterCode(c, bash, ctx), w.laterCode(c, zsh, ctx))
}
