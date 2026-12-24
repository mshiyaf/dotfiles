package main

import (
	"path"
	"slices"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

const maxWrappers = 16

func (w *walker) call(args []value, redirs []*syntax.Redirect) *finding {
	return w.callWithContext(args, redirs, gitContext{}, 0)
}

var takesAssignments = set("env", "sudo", "doas")

func (w *walker) callWithContext(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	f := w.nextWord(args, redirs, ctx, depth)
	if len(args) > 0 && args[0].known && takesAssignments[programName(args[0].text)] {
		// In env A=$x git log, x can hold a program of its own.
		w.inspection.inherited = w.inspection.inherited || slices.ContainsFunc(args[1:], func(a value) bool {
			return a.multi && strings.Contains(a.prefix, "=")
		})
	}
	if f != nil || !w.inference || len(args) == 0 || args[0].known {
		return f
	}
	if f := first(w.unknownInFolder(args[0], args[1:], ctx), w.unknownShell(args[0], args[1:], redirs, ctx)); f != nil || len(args) == 1 {
		return f
	}
	return w.laterWords(args[1:], redirs, ctx, depth)
}

// nextWord reads the command at the first word that is known, trying each
// unknown word before it as the program too.
func (w *walker) nextWord(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if len(args) == 0 {
		return nil
	}
	if depth > maxWrappers {
		return &finding{Rule: "depth", Detail: "too many nested command wrappers"}
	}
	for i, a := range args {
		if a.known {
			if i > 0 && strings.HasPrefix(a.text, "-") {
				if f := w.shell(bash, args[i:], redirs, ctx, false); f != nil {
					return f
				}
			}
			if f := w.namedCall(programName(a.text), args[i+1:], redirs, ctx, depth); f != nil || !w.inference || i == 0 {
				return f
			}
			// A preceding unknown may stand for a wrapper that accepts assignments.
			child := skipLiteralAssignments(args[i:])
			if len(child) < len(args)-i {
				if f := w.operandsCode(args[i:len(args)-len(child)], ctx); f != nil {
					return f
				}
				return w.callWithContext(child, redirs, ctx, depth+1)
			}
			return nil
		}
		if w.functions != nil {
			w.functions.indirect = true
		}
		if a.limited {
			return &finding{Rule: "word-limit", Detail: "too many expansions in command position"}
		}
		if a.array {
			return &finding{Rule: "array-command", Detail: "an array or positional expansion can supply the executable"}
		}
		for _, prog := range [...]string{"git-push", "git-send-pack", "git-http-push", "git-lfs", "git-subtree", "git-svn", "git-flow", "gh"} {
			if a.couldName(prog) {
				if f := w.namedCall(prog, args[i+1:], redirs, ctx, depth); f != nil {
					return f
				}
			}
		}
		if a.couldName("git") {
			if a.multi && path.Base(a.prefix) == "git" {
				return unknownGitSubcommand()
			}
			if f := w.git(args[i+1:], ctx, ctx.aliasDepth); f != nil {
				return f
			}
		}
		// An empty expansion can leave a literal program name, such as
		// env in $(true)env. The Git case has already been read above.
		if w.inference && a.prefix == "" && a.suffix != "" && a.suffix != "git" && !strings.ContainsRune(a.suffix, '/') {
			if f := w.namedCall(a.suffix, args[i+1:], redirs, ctx, depth); f != nil {
				return f
			}
		}
		// In zsh it can also leave =name, which names the program's path,
		// and zsh resolves ==name too.
		if name := strings.TrimLeft(a.suffix, "="); w.forms != nil && w.dialect == zsh && a.prefix == "" &&
			name != "" && name != a.suffix && !strings.ContainsRune(name, '/') {
			if f := w.namedCall(name, args[i+1:], redirs, ctx, depth); f != nil {
				return f
			}
		}
		if w.inference {
			if f := w.possibleShell(a, args[i+1:], redirs, ctx); f != nil {
				return f
			}
			if f := w.apart(func(w *walker) *finding {
				return w.printedCommand(a, args[i+1:], redirs, ctx, depth)
			}); f != nil {
				return f
			}
		}
		// A leading expansion can leave a later word in command position,
		// or supply a shell/eval wrapper for a following literal script.
		if i+1 < len(args) {
			next := args[i+1]
			if next.known && strings.Contains(next.text, "git") && strings.Contains(next.text, "push") {
				if f := w.inspection.parseAndWalk(next.text, w.dialect, false, w.depth+1, ctx); f != nil {
					return f
				}
			}
		}
	}
	return nil
}

// printedCommand reads an unquoted substitution in command position as the
// words it is known to print, such as those of a here-document.
func (w *walker) printedCommand(a value, rest []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if a.word == nil || len(a.word.Parts) != 1 || !a.multi {
		return nil
	}
	x, ok := a.word.Parts[0].(*syntax.CmdSubst)
	if !ok {
		return nil
	}
	for i, text := range w.printedCode(stmtNodes(x.Stmts)) {
		if i == maxFieldChoices {
			if w.mentions(x) {
				return &finding{Rule: "code-mentions-push", Detail: "a substitution that mentions a push prints too many commands"}
			}
			break
		}
		var words []value
		for _, field := range strings.Fields(text) {
			words = append(words, printedValue(field))
		}
		if len(words) > 0 && words[0].known {
			if f := w.callWithContext(append(words, rest...), redirs, ctx, depth+1); f != nil {
				return f
			}
		}
	}
	return nil
}

// printedValue is a word that some code prints, with unknownField in it for
// unknown parts.
func printedValue(text string) value {
	before, _, unknown := strings.Cut(text, unknownField)
	if !unknown {
		return knownValue(text)
	}
	return value{
		text: strings.ReplaceAll(text, unknownField, ""), prefix: before,
		suffix: text[strings.LastIndex(text, unknownField)+len(unknownField):], marked: text, multi: true,
	}
}

func skipLiteralAssignments(args []value) []value {
	for i, a := range args {
		name, _, ok := strings.Cut(a.text, "=")
		if !a.known || !ok || !syntax.ValidName(name) {
			return args[i:]
		}
	}
	return nil
}

func programName(text string) string {
	return path.Base(strings.TrimLeft(text, "=!"))
}

func (a value) couldName(name string) bool {
	if a.known {
		return programName(a.text) == name
	}
	// A fixed basename can identify the executable even if its directory
	// is unknown. A bare expansion gives us no such evidence.
	tail := a.text[strings.LastIndexByte(a.text, '/')+1:]
	if !a.glob && tail == "" {
		// Unquoted splitting can still expose a fixed executable before
		// an expansion that is followed by a slash.
		return a.multi && strings.HasPrefix(programName(a.prefix), name)
	}
	if i := strings.LastIndexByte(a.suffix, '/'); i >= 0 && !a.multi {
		return a.suffix[i+1:] == name
	}
	if !a.glob && (a.prefix == "" || strings.LastIndexByte(a.text, '/') >= len(a.prefix)) {
		if !a.multi && !strings.HasSuffix(name, a.suffix) {
			return false
		}
		// The literal text after the last slash must fit inside the
		// basename, with unknown parts able to fill the gaps.
		for i := 0; i < len(tail); i++ {
			at := strings.IndexByte(name, tail[i])
			if at < 0 {
				return false
			}
			name = name[at+1:]
		}
		return true
	}
	// Go's path matcher does not implement shell character classes or
	// shell bracket negation. Use the literal prefix for those patterns.
	if a.pattern != "" && !strings.Contains(a.pattern, "[[") &&
		!strings.Contains(a.pattern, "[!") {
		if matches, err := path.Match(path.Base(a.pattern), name); err == nil {
			return matches
		}
	}
	prefix := strings.TrimLeft(a.prefix, "=!")
	// Unknown text can provide a pathname ending in the executable name.
	// A slash already present also anchors the basename prefix.
	if i := strings.LastIndexByte(prefix, '/'); i >= 0 {
		prefix = prefix[i+1:]
	}
	return strings.HasPrefix(name, prefix) || a.multi && strings.HasPrefix(prefix, name)
}

// argumentReaders are the programs whose arguments namedCall reads; a shell
// function, a shell and a wrapper read them too.
var argumentReaders = set("git", "git-push", "git-send-pack", "git-http-push", "git-subtree", "git-lfs", "git-svn",
	"git-flow", "gh", "eval", "env", "find")

// readsArguments reports whether namedCall reads prog's arguments.
func (w *walker) readsArguments(prog string) bool {
	_, shell := shells[prog]
	_, wrapper := w.lookupWrapper(prog)
	return argumentReaders[prog] || w.inference && suPrograms[prog] || shell || wrapper || w.functions != nil && len(w.functions.byName[prog]) > 0
}

func (w *walker) lookupWrapper(prog string) (wrapper, bool) {
	// The zsh parser represents its coproc precommand as a command word.
	if w.inference && prog == "coproc" {
		return wrapper{}, true
	}
	if w.inference && prog == "sshpass" {
		return wrapper{short: "fdpP"}, true
	}
	if w.inference {
		switch prog {
		case "unbuffer":
			return wrapper{}, true
		case "caffeinate":
			return wrapper{short: "tw"}, true
		}
	}
	wr, ok := wrappers[prog]
	return wr, ok
}

// limitedArgs reports a word past the expansion budget (expandWords). Within
// the budget its fields would be known; past it no reader may take it as less.
func limitedArgs(args []value) bool {
	for _, a := range args {
		if a.limited {
			return true
		}
	}
	return false
}

func wordLimitArgs() *finding {
	return &finding{Rule: "word-limit", Detail: "an argument exceeded the expansion limit"}
}

func (w *walker) namedCall(prog string, args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if limitedArgs(args) && w.readsArguments(prog) && !w.limitedData(prog, args) {
		return wordLimitArgs()
	}
	if w.functions != nil {
		switch prog {
		case "eval", "source", ".", "trap", "alias", "autoload", "zmodload":
			w.functions.indirect = true
		}
		decls := w.functions.byName[prog]
		if w.inference && len(decls) > 0 && (depth > 0 || slices.ContainsFunc(args, func(a value) bool { return a.brace })) {
			// A wrapper or brace expansion supplies a possible call. The
			// whole-tree unbound scan still checks unknown arguments.
			w.functions.indirect = true
		}
		for _, decl := range decls {
			if f := w.invokeFunction(decl, args, ctx); f != nil {
				return f
			}
		}
	}
	if w.forms != nil {
		if f := w.formCall(prog, args, ctx); f != nil {
			return f
		}
	}
	switch prog {
	case "git":
		return w.git(args, ctx, ctx.aliasDepth)
	case "git-push", "git-send-pack", "git-http-push":
		return pushFound(prog)
	case "git-subtree", "git-lfs", "git-svn", "git-flow":
		family := strings.TrimPrefix(prog, "git-")
		if f := gitFamilyPush(family, args); f != nil || !w.inference {
			return f
		}
		return morePublishing(family, args)
	case "gh":
		return ghPush(args)
	case "eval":
		return w.eval(args, ctx)
	case "env":
		return w.envCall(args, redirs, ctx, depth)
	case "find":
		for i, a := range args {
			if w.inference && couldBeFindExec(a) && i+1 < len(args) && !args[i+1].glob {
				// It can be -exec, or end with it.
				if f := w.apart(func(w *walker) *finding {
					return w.callWithContext(args[i+1:findCommandEnd(args, i+1)], nil, ctx, depth+1)
				}); f != nil {
					return f
				}
			}
			if a.known && findExec[a.text] {
				end := findCommandEnd(args, i+1)
				inner := ctx
				inner.uncertain = inner.uncertain || strings.HasSuffix(a.text, "dir")
				if f := w.callWithContext(args[i+1:end], nil, inner, depth+1); f != nil {
					return f
				}
				if w.inference {
					if f := w.apart(func(w *walker) *finding {
						return w.findFiles(args[:i], args[i+1:end], inner, depth)
					}); f != nil {
						return f
					}
				}
			}
		}
		return nil
	}
	if w.inference {
		switch prog {
		case "source", ".":
			return w.source(args, ctx)
		case "emulate":
			return w.emulate(args, ctx)
		case "trap":
			return w.trap(args, ctx)
		case "ssh", "autossh":
			return w.ssh(prog, args, ctx)
		case "hc":
			return w.herdr(args, redirs, ctx, depth)
		case "export", "declare", "typeset", "local", "readonly":
			for _, a := range args {
				w.exportsFunction(a)
			}
			return w.operandsCode(args, ctx)
		case "printf":
			return w.writesCodeVar(printfTargets(args))
		case "read", "mapfile", "readarray", "getopts", "vared":
			return w.writesCodeVar(args)
		}
	}
	if w.inference && suPrograms[prog] {
		return w.su(prog, args, redirs, ctx, depth)
	}
	if d, ok := shells[prog]; ok {
		return w.shell(d, args, redirs, ctx, true)
	}
	if w.inference && prog == "xargs" {
		// The older table reads the value of -d as the command.
		for _, a := range args {
			if a.known && strings.HasPrefix(a.text, "-") && !strings.HasPrefix(a.text, "--") && strings.Contains(a.text, "d") {
				if f := w.apart(func(w *walker) *finding {
					return w.xargsDelimiter(args, redirs, ctx, depth)
				}); f != nil {
					return f
				}
				break
			}
		}
	}
	if wr, ok := w.lookupWrapper(prog); ok {
		invocation, f := wrapperCommand(prog, wr, args)
		if f != nil {
			return f
		}
		if prog == "sudo" || prog == "doas" {
			ctx.uncertain = true // user, environment or cwd can change
		}
		if invocation.code != nil {
			if f := w.wrapperCode([]value{*invocation.code}, ctx); f != nil || w.forms == nil {
				return f
			}
			// The user's shell runs it, and that can be zsh.
			return w.userShellCode(prog, *invocation.code, ctx)
		}
		child := args[invocation.pos:]
		if w.inference && len(child) == 0 && (prog == "sudo" || prog == "doas" || prog == "script") {
			// With -s or -i, or for script always, the user's shell reads the input.
			return first(w.inputCode(bash, ctx), w.inputCode(zsh, ctx))
		}
		if w.inference && prog == "sudo" && len(child) > 0 && isEnvOperand(child[0].prefix) && child[0].prefix[0] != '/' {
			// sudo takes assignments with any name, then more options.
			if f := w.operandsCode(child[:1], ctx); f != nil {
				return f
			}
			name, val, _ := strings.Cut(child[0].prefix, "=")
			return w.namedCall(prog, child[1:], redirs, ctx.withEnv(name, knownOrUnknown(val, child[0].known)), depth)
		}
		if w.inference && (prog == "coproc" || prog == "nocorrect") {
			if next := skipLiteralAssignments(child); len(next) < len(child) {
				if f := w.operandsCode(child[:len(child)-len(next)], ctx); f != nil {
					return f
				}
				if f := w.callWithContext(next, redirs, ctx, depth+1); f != nil {
					return f
				}
			}
		}
		switch prog {
		case "flock":
			if len(child) == 2 && child[0].known && (child[0].text == "-c" || child[0].text == "--command") {
				return w.wrapperCode(child[1:], ctx)
			}
		case "watch":
			if !invocation.exec {
				f := w.wrapperCode(child, ctx)
				if f == nil && w.inference {
					// Its shell splits the joined words again.
					if f = w.checkCode(w.joinedCode(child), bash, ctx); f != nil && f.Rule != "push" {
						f = nil
					}
				}
				return f
			}
		case "parallel":
			if w.inference && invocation.ownStrings {
				if c := w.joinedCode(child); len(child) > 0 && c.mentions || slices.ContainsFunc(append(child[:len(child):len(child)], invocation.argFiles...), func(a value) bool {
					return mentionsPush(a.text) || w.wordMentions(a.word)
				}) || ctx.inputMentions() {
					return &finding{Rule: "code-mentions-push", Detail: "parallel jobs that mention a push, with their own replacement strings"}
				}
			}
			return w.parallel(child, invocation, ctx)
		case "xargs":
			return w.xargs(child, invocation, redirs, ctx, depth)
		}
		return w.callWithContext(child, redirs, ctx, depth+1)
	}
	return nil
}

var suPrograms = set("su", "runuser")

// runuser -u takes a command after its options.
var runuserOptions = wrapper{short: "ugGwscC", long: set("user", "group", "supp-group", "whitelist-environment", "shell", "command", "session-command")}

// su reads the code su or runuser hands to a shell. Options may follow
// operands, and words after -- go to the shell, which has its own -c, so every
// word is tried as the option.
func (w *walker) su(prog string, args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	ctx.uncertain = true // user, environment and cwd can change
	userCommand, code := false, false
	if prog == "runuser" {
		args = runuserLongOptions(args)
	}
	for i, a := range args {
		text, attached, found := suCode(a.prefix)
		if a.known && prog == "runuser" && strings.HasPrefix(a.text, "-") {
			name, _, _ := wrapperValueOption(a.text, runuserOptions)
			userCommand = userCommand || name == "u" || name == "user"
		}
		if !found {
			continue
		}
		code = true
		v := a
		v.prefix = text
		if a.known {
			v = knownValue(text)
			if !attached {
				if i+1 == len(args) {
					continue
				}
				v = args[i+1]
			}
		}
		if f := w.wrapperCode([]value{v}, ctx); f != nil {
			return f
		}
		if !v.known && w.inference {
			ctx := ctx
			ctx.shellText = true
			c := w.valueCode(v)
			if f := first(w.checkCode(c, bash, ctx), w.checkCode(c, zsh, ctx)); f != nil {
				return f
			}
		}
		// The user's shell may be zsh. Only bash's reading must parse.
		if v.known {
			if f := w.inspection.parseAndWalk(v.text, zsh, false, w.depth+1, ctx); f != nil {
				return f
			}
		}
	}
	if !userCommand {
		if code {
			return nil
		}
		// The user's shell reads its input, and may be zsh.
		return first(w.inputCode(bash, ctx), w.inputCode(zsh, ctx))
	}
	invocation, f := wrapperCommand(prog, runuserOptions, args)
	if f != nil {
		return f
	}
	return w.callWithContext(args[invocation.pos:], redirs, ctx, depth+1)
}

// runuserLongOptions spells out shortened long options that take a value.
func runuserLongOptions(args []value) []value {
	args = slices.Clone(args)
	for i, a := range args {
		short, isLong := strings.CutPrefix(a.text, "--")
		name, val, attached := strings.Cut(short, "=")
		if !a.known || !isLong || name == "" || runuserOptions.long[name] {
			continue
		}
		var matches []string
		for long := range runuserOptions.long {
			if strings.HasPrefix(long, name) {
				matches = append(matches, long)
			}
		}
		if len(matches) == 1 {
			full := "--" + matches[0]
			if attached {
				full += "=" + val
			}
			args[i] = knownValue(full)
		}
	}
	return args
}

// suCode finds a -c or --command option in a word and the code attached to it.
func suCode(word string) (code string, attached, found bool) {
	if long, ok := strings.CutPrefix(word, "--"); ok {
		name, val, eq := strings.Cut(long, "=")
		// getopt_long accepts any unambiguous abbreviation.
		found := name != "" && (strings.HasPrefix("command", name) || strings.HasPrefix("session-command", name))
		return val, eq, found
	}
	if !strings.HasPrefix(word, "-") {
		return "", false, false
	}
	for i := 1; i < len(word); i++ {
		switch word[i] {
		case 'c', 'C':
			return word[i+1:], i+1 < len(word), true
		case 's', 'g', 'G', 'w', 'u':
			return "", false, false // The rest is that option's value.
		}
	}
	return "", false, false
}

// findCommandEnd finds the ; or + that ends the command of find -exec.
func findCommandEnd(args []value, from int) int {
	for i := from; i < len(args); i++ {
		if args[i].known && (args[i].text == ";" || args[i].text == "+") {
			return i
		}
	}
	return len(args)
}

// findFiles reads the command of find -exec with file names in it.
func (w *walker) findFiles(before, command []value, ctx gitContext, depth int) *finding {
	named, ok := withFileNames(command, value{})
	if !ok {
		return nil
	}
	if f := w.callWithContext(named, nil, ctx, depth+1); f != nil {
		return f
	}
	// The files are likely those the other words name.
	seen := map[string]bool{}
	for _, file := range before {
		if !file.known || seen[file.text] || strings.HasPrefix(file.text, "-") {
			continue
		}
		seen[file.text] = true
		named, _ = withFileNames(command, file)
		if f := w.callWithContext(named, nil, ctx, depth+1); f != nil {
			return f
		}
	}
	return nil
}

// withFileNames puts a file's name, known or not, in the place of each {}.
func withFileNames(args []value, file value) (named []value, found bool) {
	named = slices.Clone(args)
	for i, a := range args {
		if !a.known || !strings.Contains(a.text, "{}") {
			continue
		}
		found = true
		if file.known {
			named[i] = knownValue(strings.ReplaceAll(a.text, "{}", file.text))
			continue
		}
		named[i] = value{
			text:   strings.ReplaceAll(a.text, "{}", ""),
			prefix: a.text[:strings.Index(a.text, "{}")],
			suffix: a.text[strings.LastIndex(a.text, "{}")+2:],
			marked: strings.ReplaceAll(a.text, "{}", unknownField),
			word:   a.word,
		}
	}
	return named, found
}

func couldBeFindExec(a value) bool {
	if a.known || a.glob {
		return false
	}
	for option := range findExec {
		if strings.HasPrefix(option, a.prefix) {
			return true
		}
	}
	return false
}

var findExec = set("-exec", "-execdir", "-ok", "-okdir")

type wrapperInvocation struct {
	pos          int
	code         *value
	exec         bool
	inputUnknown bool
	replace      *value
	argFiles     []value
	filesRead    bool // parallelFiles has put the lines in place of the files
	ownStrings   bool // parallel builds jobs in a way the guard does not follow
}

func wrapperCommand(prog string, wr wrapper, args []value) (wrapperInvocation, *finding) {
	in := wrapperInvocation{}
	i := 0
	var scriptFile, endOptions bool
	for i < len(args) {
		a := args[i]
		if !a.known && (a.prefix == "" || strings.HasPrefix(a.prefix, "-")) {
			return in, wrapperFields(prog)
		}
		if !a.known || !strings.HasPrefix(a.text, "-") || a.text == "-" {
			if prog == "script" && !scriptFile {
				if a.multi || a.brace {
					return in, wrapperFields(prog)
				}
				scriptFile = true
				i++
				continue
			}
			break
		}
		switch {
		case a.text == "--":
			endOptions = true
			i++
			goto positional
		case prog == "command" && (a.text == "-v" || a.text == "-V"),
			prog == "taskset" && tasksetPidMode(a.text):
			in.pos = len(args)
			return in, nil
		}
		name, attachedText, attached := wrapperValueOption(a.text, wr)
		if prog == "watch" && watchExec(a.text, name) {
			in.exec = true
		}
		if (prog == "xargs" || prog == "parallel") &&
			(a.text == "--null" || strings.ContainsRune(shortFlags(a.text, name), '0')) {
			in.inputUnknown = true
		}
		if prog == "xargs" && (a.text == "--replace" || strings.HasPrefix(a.text, "-i") && !strings.HasPrefix(a.text, "--")) {
			pattern := strings.TrimPrefix(a.text, "-i")
			if a.text == "--replace" || pattern == "" {
				pattern = "{}"
			}
			v := knownValue(pattern)
			in.replace = &v
			i++
			continue
		}
		if name != "" {
			v := knownValue(attachedText)
			if !attached {
				i++
				if i == len(args) {
					break
				}
				v = args[i]
				if v.multi || v.brace {
					return in, wrapperFields(prog)
				}
			}
			switch prog {
			case "script", "flock":
				if name == "c" || name == "command" {
					in.code = &v
				}
			case "xargs":
				in.inputUnknown = in.inputUnknown || xargsInputOptions[name]
				if name == "I" || name == "replace" {
					in.replace = &v
				}
				if name == "a" || name == "arg-file" {
					in.argFiles = append(in.argFiles, v)
				}
			case "parallel":
				in.inputUnknown = in.inputUnknown || parallelInputOptions[name]
				in.ownStrings = in.ownStrings || parallelOwnStrings[name]
				if name == "a" || name == "arg-file" || name == "argfile" {
					in.argFiles = append(in.argFiles, v)
				}
			}
		}
		i++
	}

positional:
	after := wr.after
	if prog == "chrt" && i < len(args) {
		// Some policies accept a command with the priority omitted.
		if _, err := strconv.Atoi(args[i].text); err == nil || !args[i].known {
			after = 1
		}
	}
	in.pos = min(i+after, len(args))
	for _, a := range args[i:in.pos] {
		if a.multi || a.brace {
			return in, wrapperFields(prog)
		}
	}
	if prog == "script" && !endOptions {
		in.pos = len(args)
	}
	return in, nil
}

// tasksetPidMode reports whether a taskset option selects pid mode (-p,
// --pid), in which taskset sets an existing process's affinity and runs no
// command: its operands are a mask and a pid. util-linux parses options with
// "+apchV" (none takes a value, option parsing stops at the first operand), so
// a p anywhere in a short cluster (-pc, -cp) is the flag, and getopt_long takes
// any unambiguous prefix of --pid.
func tasksetPidMode(option string) bool {
	if long, ok := strings.CutPrefix(option, "--"); ok {
		return long != "" && strings.HasPrefix("pid", long)
	}
	return strings.ContainsRune(option[1:], 'p')
}

func wrapperValueOption(option string, wr wrapper) (name, arg string, attached bool) {
	if long, ok := strings.CutPrefix(option, "--"); ok {
		name, arg, attached := strings.Cut(long, "=")
		if wr.long[name] {
			return name, arg, attached
		}
	} else {
		for i := 1; i < len(option); i++ {
			if strings.IndexByte(wr.short, option[i]) >= 0 {
				return option[i : i+1], option[i+1:], i+1 < len(option)
			}
		}
	}
	return "", "", false
}

func takesWrapperValue(option string, wr wrapper) bool {
	name, _, attached := wrapperValueOption(option, wr)
	return name != "" && !attached
}

func watchExec(option, valueOption string) bool {
	if strings.HasPrefix(option, "--") {
		return option == "--exec"
	}
	return strings.ContainsRune(shortFlags(option, valueOption), 'x')
}

func shortFlags(option, valueOption string) string {
	if strings.HasPrefix(option, "--") {
		return ""
	}
	if valueOption != "" {
		option, _, _ = strings.Cut(option, valueOption)
	}
	return option
}

func (w *walker) wrapperCode(args []value, ctx gitContext) *finding {
	return w.wrapperCodeWithArgs(args, nil, ctx)
}

func (w *walker) wrapperCodeWithArgs(args, appended []value, ctx gitContext) *finding {
	f := w.wrapperCodeReading(args, appended, ctx, false)
	if f == nil && w.inference && slices.ContainsFunc(args, func(a value) bool { return !a.known && a.multi }) {
		f = w.wrapperCodeReading(args, appended, ctx, true)
	}
	if f != nil || !w.inference {
		return f
	}
	c := w.joinedCode(args)
	w.inspection.inherited = w.inspection.inherited || c.uncertain
	if c.uncertain && (c.mentions || ctx.inputMentions()) {
		return &finding{Rule: "code-mentions-push", Detail: "a command line that mentions a push has an unknown part"}
	}
	return nil
}

// wrapperCodeReading reads the joined words as code. With split, a word that
// can be several fields stays unquoted, since the shell splits it again.
func (w *walker) wrapperCodeReading(args, appended []value, ctx gitContext, split bool) *finding {
	text, f := wrapperCodeText(args, split)
	if f != nil {
		return f
	}
	return w.inspection.walkSource(text, bash, true, w.depth+1, ctx, appended)
}

// wrapperCodeText joins the words as code, with unknown words as a variable.
func wrapperCodeText(args []value, split bool) (string, *finding) {
	parts := make([]string, 0, len(args))
	for _, a := range args {
		if a.limited {
			return "", &finding{Rule: "word-limit", Detail: "wrapper command exceeded the expansion limit"}
		}
		if a.known {
			parts = append(parts, a.text)
		} else if split && a.multi {
			parts = append(parts, a.prefix+`$__push_guard_unknown`+a.suffix)
		} else {
			parts = append(parts, a.prefix+`"$__push_guard_unknown"`+a.suffix)
		}
	}
	return strings.Join(parts, " "), nil
}

func wrapperFields(name string) *finding {
	return &finding{Rule: "wrapper-option-fields", Detail: name + " option or operand can split into a command"}
}

var envOptions = wrapper{short: "uCP", long: set("unset", "chdir")}

func (w *walker) envCall(args []value, redirs []*syntax.Redirect, ctx gitContext, depth int) *finding {
	if depth > maxWrappers {
		return &finding{Rule: "depth", Detail: "too many nested env expansions"}
	}
	operands := false // after --
	assigns := isAssignment
	if w.inference {
		assigns = func(t string) bool { return isEnvOperand(t) && (operands || !strings.HasPrefix(t, "-")) }
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !a.known && !assigns(a.prefix) {
			if a.multi && !operands {
				return wrapperFields("env")
			}
			// It can also be empty and vanish, or be an assignment without a name.
			skipped := a.multi || strings.HasPrefix(a.prefix, "=")
			if f := w.callWithContext(args[i:], redirs, ctx, depth+1); f != nil || !w.inference || !skipped {
				return f
			}
			continue
		}
		t := a.text
		if !a.known {
			t = a.prefix
		}
		switch {
		case t == "--" && !operands:
			if !w.inference {
				return w.callWithContext(args[i+1:], redirs, ctx, depth+1)
			}
			operands = true
		case w.inference && t == "-" && !operands:
			// The same as -i, or the zsh modifier in the older reading.
			if f := w.callWithContext(args[i:], redirs, ctx, depth+1); f != nil {
				return f
			}
			ctx.uncertain = true
		case w.inference && strings.HasPrefix(t, "="):
			// An assignment without a name, or a program: zsh expands =git
			// to its path.
			if f := w.callWithContext(args[i:], redirs, ctx, depth+1); f != nil {
				return f
			}
		case assigns(t):
			if f := w.operandsCode(args[i:i+1], ctx); f != nil {
				return f
			}
			k, v, _ := strings.Cut(t, "=")
			ctx = ctx.withEnv(k, knownOrUnknown(v, a.known))
			if a.multi {
				ctx.uncertain = true
			}
		case strings.HasPrefix(t, "-") && t != "-" && !operands:
			if full, short := fullSplitOption(t); w.inference && short {
				// Beside the older reading, which skips the option.
				if f := w.envCall(append([]value{knownValue(full)}, args[i+1:]...), redirs, ctx, depth); f != nil {
					return f
				}
			}
			if raw, separate, split := envSplitOption(t); split {
				if separate {
					i++
					if i == len(args) {
						return nil
					}
					if !args[i].known {
						return wrapperFields("env")
					}
					raw = args[i].text
				}
				splitArgs, ok := splitEnvString(raw)
				if !ok {
					return wrapperFields("env")
				}
				return w.envCall(append(splitArgs, args[i+1:]...), redirs, ctx, depth+1)
			}
			if t == "-i" || t == "--ignore-environment" || strings.HasPrefix(t, "--unset") ||
				strings.HasPrefix(t, "--chdir") || strings.ContainsAny(t[1:], "uCP") {
				ctx.uncertain = true
			}
			if takesWrapperValue(t, envOptions) {
				i++
				if i < len(args) && (args[i].multi || args[i].brace) {
					return wrapperFields("env")
				}
			}
		default:
			return w.callWithContext(args[i:], redirs, ctx, depth+1)
		}
	}
	return nil
}

// isEnvOperand reports an operand env and sudo take as an assignment: any word
// with = after its first character, whatever the name.
func isEnvOperand(t string) bool { return strings.IndexByte(t, '=') > 0 }

// fullSplitOption spells out a shortened --split-string: getopt_long accepts
// any unambiguous abbreviation.
func fullSplitOption(option string) (full string, short bool) {
	const name = "--split-string"
	given, _, _ := strings.Cut(option, "=")
	if len(given) <= 2 || given == name || !strings.HasPrefix(name, given) {
		return option, false
	}
	return name + option[len(given):], true
}

func envSplitOption(option string) (text string, separate, ok bool) {
	if option == "--split-string" {
		return "", true, true
	}
	if s, ok := strings.CutPrefix(option, "--split-string="); ok {
		return s, false, true
	}
	if strings.HasPrefix(option, "--") {
		return "", false, false
	}
	for i := 1; i < len(option); i++ {
		switch option[i] {
		case 'u', 'C', 'P':
			return "", false, false
		case 'S':
			return option[i+1:], i+1 == len(option), true
		}
	}
	return "", false, false
}

// GNU env -S splits one string into argv and prepends those fields to the
// remaining arguments. It does not interpret shell operators or substitutions.
func splitEnvString(s string) ([]value, bool) {
	var args []value
	var word strings.Builder
	var quote byte
	started := false
	flush := func() {
		if started {
			args = append(args, knownValue(word.String()))
			word.Reset()
			started = false
		}
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quote == 0 && strings.ContainsRune(" \t\n\r\v\f", rune(c)):
			flush()
		case quote == 0 && c == '#' && !started:
			return args, true
		case c == quote:
			quote = 0
		case quote == 0 && (c == '\'' || c == '"'):
			quote, started = c, true
		case c == '$' && quote != '\'':
			// env can interpolate values from its own environment.
			return nil, false
		case c == '\\' && i+1 < len(s):
			next := s[i+1]
			if quote == '\'' && next != '\\' && next != '\'' {
				word.WriteByte(c)
				continue
			}
			i++
			switch next {
			case '_':
				if quote == 0 {
					flush()
					continue
				}
				next = ' '
			case 'c':
				flush()
				return args, quote == 0
			case 't':
				next = '\t'
			case 'n':
				next = '\n'
			case 'r':
				next = '\r'
			case 'v':
				next = '\v'
			case 'f':
				next = '\f'
			case '\\', '"', '\'', '#', '$':
			default:
				return nil, false
			}
			word.WriteByte(next)
			started = true
		default:
			word.WriteByte(c)
			started = true
		}
	}
	flush()
	return args, quote == 0
}
