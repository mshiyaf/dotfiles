package main

import (
	"path"
	"slices"
	"strings"
)

// A word past the expansion limit is unknown, and a program whose arguments the
// guard reads asks for it. These are the places where it is only data: operands
// of a program, or of a Git command, that runs no other program.

// dataPrograms run nothing, whatever their operands are.
var dataPrograms = set("rm", "rmdir", "ls", "cp", "mv", "ln", "mkdir", "touch", "chmod", "chown", "chgrp", "cat",
	"stat", "du", "wc", "head", "tail")

// dataGitCommands are the Git commands whose operands are only paths.
var dataGitCommands = set("add", "rm", "mv", "ls-files")

// dataWrappers run the command after their options, and nothing else.
var dataWrappers = set("sudo", "doas", "nice", "ionice", "nohup", "timeout", "time")

// limitedData reports whether every word past the limit is an operand of such a
// program. All words up to that program must be known.
func (w *walker) limitedData(prog string, args []value) bool {
	if w.functions != nil && len(w.functions.byName[prog]) > 0 {
		return false
	}
	head := args[:slices.IndexFunc(args, func(a value) bool { return a.limited })]
	if prog == "git" {
		return len(head) > 0 && head[0].known && dataGitCommands[head[0].text]
	}
	wr, ok := w.lookupWrapper(prog)
	if !ok || !dataWrappers[prog] || slices.ContainsFunc(head, func(a value) bool { return !a.known }) {
		return false
	}
	in, f := wrapperCommand(prog, wr, head)
	if f != nil || in.code != nil || in.pos >= len(head) {
		return false
	}
	name := head[in.pos].text
	if dir := path.Dir(name); strings.Contains(name, "/") && dir != "/bin" && dir != "/usr/bin" {
		return false
	}
	name = path.Base(name)
	if dataPrograms[name] {
		return w.functions == nil || len(w.functions.byName[name]) == 0
	}
	return w.limitedData(name, args[in.pos+1:])
}
