package main

import (
	"maps"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Code kept in a string that runs later: traps, prompts, and the variables and
// Git settings that name a command. All of it belongs to the inference reading.

// valueCode is the code text of a word that has been expanded already.
func (w *walker) valueCode(v value) *codeText {
	if v.known {
		return &codeText{texts: []string{v.text}}
	}
	c := &codeText{texts: []string{v.code()}, uncertain: true}
	c.mentions = mentionsPush(v.text) || w.wordMentions(v.word)
	if v.word != nil {
		c.texts = append(c.texts, w.substTexts(v.word)...)
	}
	return c
}

// unreadPush reports code that mentions a push and does not parse, so that
// walking it shows only what comes before the error. Text that zsh reads in
// another way than the parser does counts as not parsing.
func unreadPush(src string, d dialect) bool {
	if !mentionsPush(strings.ReplaceAll(src, unknownField, "")) {
		return false
	}
	file, err := syntax.NewParser(syntax.Variant(d.lang())).Parse(strings.NewReader(src), "")
	return err != nil || d == zsh && checkZshRejected(file) != nil
}

func parses(src string, d dialect) bool {
	_, err := syntax.NewParser(syntax.Variant(d.lang())).Parse(strings.NewReader(src), "")
	return err == nil
}

// laterCode checks code whose shell is not the one reading the command. Text
// that does not parse asks only when it mentions a push.
func (w *walker) laterCode(c *codeText, d dialect, ctx gitContext) *finding {
	if f := w.checkCode(c, d, ctx); f != nil {
		return f
	}
	for _, text := range c.texts {
		if strings.ContainsAny(text, "$`") && !parses(text, d) {
			w.inspection.inherited = true // Nothing has read its variables.
		}
		if unreadPush(text, d) {
			return &finding{Rule: "code-mentions-push", Detail: "code that mentions a push and does not parse"}
		}
	}
	return nil
}

// trapOption matches the words that make trap print or reset traps. Any other
// word, such as '- git push', is code; only the walk for the zsh forms uses
// this.
var trapOption = regexp.MustCompile(`^-[lpP]*$`)

// trap reads the code operand of trap, for any signal.
func (w *walker) trap(args []value, ctx gitContext) *finding {
	ctx.shellText = true // Its variables expand now, and the shell splits them later.
	for _, a := range args {
		if a.known && a.text == "--" {
			continue
		}
		if a.known && strings.HasPrefix(a.text, "-") && (w.forms == nil || trapOption.MatchString(a.text)) {
			return nil // It prints or resets traps.
		}
		if a.known && w.strict && !parses(a.text, w.dialect) {
			return &finding{Rule: "parse-error", Detail: "could not parse a trap as " + w.dialect.String()}
		}
		c := w.valueCode(a)
		c.mentions = c.mentions || !a.known && ctx.inputMentions()
		if f := w.laterCode(c, w.dialect, ctx); f != nil {
			return f
		}
		if !a.multi {
			return nil
		}
		// An unknown word can vanish.
	}
	return nil
}

// A shell expands these variables: prompts, and names of startup files.
var promptVars = set("PS0", "PS1", "PS2", "PS3", "PS4", "PROMPT", "PROMPT2", "PROMPT3", "PROMPT4", "prompt",
	"RPROMPT", "RPROMPT2", "RPS1", "RPS2", "SPROMPT", "BASH_ENV", "ENV")

// A shell or Git runs these variables as commands.
var commandVars = set("PROMPT_COMMAND", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_PROXY_COMMAND", "GIT_PAGER", "PAGER",
	"MANPAGER", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "EDITOR", "VISUAL", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "SSH_ASKPASS")

func isCodeVar(name string) bool {
	return promptVars[name] || commandVars[name] || strings.HasPrefix(name, "GIT_CONFIG_VALUE_") ||
		name == "GIT_CONFIG_PARAMETERS" || strings.HasPrefix(name, "BASH_FUNC_")
}

// varCode checks what a variable's new value runs. word is the source of the
// value, or of a whole NAME=value operand.
func (w *walker) varCode(name string, c *codeText, word *syntax.Word, ctx gitContext) *finding {
	switch {
	case name == "GIT_CONFIG_PARAMETERS":
		for _, text := range c.texts {
			if f := w.configParameters(text, ctx); f != nil {
				return f
			}
		}
		return nil
	case strings.HasPrefix(name, "BASH_FUNC_"):
		// bash takes an exported function from NAME%%=() { ...; }.
		called := *c
		called.texts = nil
		for _, text := range c.texts {
			called.texts = append(called.texts, "f "+text)
		}
		return w.laterCode(&called, bash, ctx)
	case strings.HasPrefix(name, "GIT_CONFIG_VALUE_"):
		return w.settingCode(c, ctx)
	case commandVars[name]:
		return w.laterCode(c, bash, ctx)
	}
	if name == "BASH_ENV" || name == "ENV" {
		if f := w.startupValue(c, word, ctx); f != nil {
			return f
		}
	}
	return w.promptCode(c, ctx)
}

// startupValue reads a startup file that is text of this command.
func (w *walker) startupValue(c *codeText, word *syntax.Word, ctx gitContext) *finding {
	if word != nil {
		for _, part := range word.Parts {
			if x, ok := part.(*syntax.ProcSubst); ok {
				if f := w.substCode(x, bash, ctx); f != nil {
					return f
				}
			}
		}
	}
	for _, text := range c.texts {
		if descriptorPath(text) {
			return w.inputCode(bash, ctx)
		}
	}
	return nil
}

// promptCode walks the expansions of a prompt. bash decodes \nnn in it first.
func (w *walker) promptCode(c *codeText, ctx gitContext) *finding {
	if c.uncertain && c.mentions {
		return &finding{Rule: "code-mentions-push", Detail: "a prompt that mentions a push has an unknown part"}
	}
	ctx.generated = true
	for _, text := range c.texts {
		for _, src := range []string{text, promptOctal.ReplaceAllStringFunc(text, decodeANSIC)} {
			if !strings.ContainsAny(src, "$`") {
				continue
			}
			unparsed := 0
			for _, d := range []dialect{bash, zsh} {
				// A here-document has the same expansions and no others.
				doc := ": <<" + promptEnd + "\n" + src + "\n" + promptEnd
				if !parses(doc, d) {
					if unparsed++; unparsed == 2 || mentionsPush(strings.ReplaceAll(src, unknownField, "")) {
						return &finding{Rule: "parse-error", Detail: "a prompt whose code does not parse"}
					}
				}
				if f := w.inspection.walkSource(doc, d, false, w.depth+1, w.childContext(ctx), nil); f != nil {
					return f
				}
			}
		}
	}
	return nil
}

const promptEnd = "__push_guard_end"

var promptOctal = regexp.MustCompile(`\\[0-7]{1,3}`)

// assignedCode checks an assignment to a variable whose value is run.
func (w *walker) assignedCode(a *syntax.Assign) *finding {
	if !w.inference {
		return nil
	}
	if a.Name == nil || a.Naked {
		// A quoted operand of export or declare.
		return w.operandsCode(w.operandValues(a.Value), w.base)
	}
	if !isCodeVar(a.Name.Value) {
		return nil
	}
	words := []*syntax.Word{a.Value}
	if a.Array != nil {
		for _, e := range a.Array.Elems {
			words = append(words, e.Value)
		}
	}
	for _, word := range words {
		if word != nil {
			if f := w.varCode(a.Name.Value, w.wordCode(word), word, w.base); f != nil {
				return f
			}
		}
	}
	if a.Array == nil && (a.Append || usesVar(a.Value, a.Name.Value)) {
		return w.appendedCode(a.Name.Value, a.Append)
	}
	return nil
}

func usesVar(word *syntax.Word, name string) bool {
	found := false
	if word != nil {
		syntax.Walk(word, func(n syntax.Node) bool {
			x, ok := n.(*syntax.ParamExp)
			found = found || ok && x.Param != nil && x.Param.Value == name
			return !found
		})
	}
	return found
}

// appendedCode checks the values that a variable gets piece by piece, with
// += or by naming itself. A value the guard cannot put together asks. The one
// exception is a variable that only the environment has set and that names
// itself, as in PS1="$PS1 x", since += adds to a value but this can replace it.
func (w *walker) appendedCode(name string, appends bool) *finding {
	whole := w.wholeValues(name)
	if whole.unknown || appends && whole.fromOutside {
		return &finding{Rule: "code-value-unknown", Detail: "part of the value of " + name + ", which is run as code, is not known"}
	}
	for _, text := range whole.texts {
		c := &codeText{texts: []string{text}, uncertain: strings.Contains(text, unknownField)}
		c.mentions = c.uncertain && mentionsPush(strings.ReplaceAll(text, unknownField, ""))
		if f := w.varCode(name, c, nil, w.base); f != nil {
			return f
		}
	}
	return nil
}

// wholeValue is what is known about a variable that is written piece by piece.
type wholeValue struct {
	texts       []string // possible values, in the order the text writes them
	unknown     bool     // a piece was added to a value that is not known
	fromOutside bool     // a piece was added to the value in the environment
}

// wholeValues follows the writes to a variable in the order of the text.
func (w *walker) wholeValues(name string) wholeValue {
	texts, written := w.base.vars[name]
	whole := wholeValue{texts: slices.Clone(texts)}
	hidden := w.base.unclear[name] || written && len(texts) == 0 // some possible value is not in texts
	repeats := 0                                                 // loops and functions around the node
	grows := func() {
		whole.unknown = whole.unknown || hidden || repeats > 0
		whole.fromOutside = whole.fromOutside || len(whole.texts) == 0
	}
	add := func(texts []string) {
		for _, text := range texts {
			if len(whole.texts) >= maxFieldChoices {
				hidden, whole.unknown = true, true
			} else if !slices.Contains(whole.texts, text) {
				whole.texts = append(whole.texts, text)
			}
		}
	}
	extend := func(pieces []string) {
		grows()
		for _, text := range slices.Clone(whole.texts) {
			for _, piece := range pieces {
				add([]string{text + piece})
			}
		}
	}
	valueOf := func(word *syntax.Word) []string {
		if usesVar(word, name) {
			grows()
			// Read the word with the values so far.
			child := *w
			child.constants = maps.Clone(w.constants)
			child.constants[name] = slices.Clone(whole.texts)
			return child.wordCode(word).texts
		}
		return w.wordCode(word).texts
	}
	var open []bool
	syntax.Walk(w.file, func(n syntax.Node) bool {
		if n == nil {
			if last := len(open) - 1; open[last] {
				repeats--
			}
			open = open[:len(open)-1]
			return true
		}
		repeated := false
		switch x := n.(type) {
		case *syntax.ForClause, *syntax.WhileClause, *syntax.FuncDecl:
			repeated = true
		case *syntax.Assign:
			if x.Name == nil || x.Name.Value != name || x.Naked {
				break
			}
			switch {
			case x.Array != nil:
				for _, e := range x.Array.Elems {
					if e.Value != nil {
						add(w.wordCode(e.Value).texts)
					}
				}
			case x.Append && x.Value != nil:
				extend(valueOf(x.Value))
			case x.Value != nil:
				add(valueOf(x.Value))
			default:
				add([]string{""})
			}
		case *syntax.WordIter:
			if x.Name != nil && x.Name.Value == name {
				for _, item := range x.Items {
					add(w.wordCode(item).texts)
				}
			}
		case *syntax.ParamExp:
			if x.Param != nil && x.Param.Value == name && x.Exp != nil && x.Exp.Word != nil &&
				(x.Exp.Op == syntax.AssignUnset || x.Exp.Op == syntax.AssignUnsetOrNull) {
				add(w.wordCode(x.Exp.Word).texts)
			}
		case *syntax.CallExpr:
			for _, word := range x.Args {
				v := evalWord(word)
				rest, ok := strings.CutPrefix(v.text, name)
				if !ok && strings.TrimPrefix(v.text, "-v") != name {
					continue
				}
				switch {
				case !ok || rest == "" || rest[0] == '[':
					// read, printf -v and others can write it.
					hidden = true
				case rest[0] == '=' || strings.HasPrefix(rest, "+="):
					for _, a := range w.operandValues(word) {
						_, text, _ := strings.Cut(a.code(), "=")
						if rest[0] == '+' {
							extend([]string{text})
						} else {
							add([]string{text})
						}
					}
				}
			}
		}
		if repeated {
			repeats++
		}
		open = append(open, repeated)
		return true
	})
	return whole
}

// unclearVars lists the variables run as code that the text can give a value
// which constants does not hold.
func (w *walker) unclearVars() map[string]bool {
	unclear := w.base.unclear
	mark := func(name string) {
		if isCodeVar(name) && !unclear[name] {
			unclear = maps.Clone(unclear)
			if unclear == nil {
				unclear = map[string]bool{}
			}
			unclear[name] = true
		}
	}
	syntax.Walk(w.file, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.Assign:
			if x.Name != nil && !x.Naked && !literalAssignment(x).known {
				mark(x.Name.Value)
			}
		case *syntax.CallExpr:
			for _, word := range x.Args {
				name, _, _ := strings.Cut(evalWord(word).text, "=")
				name, _, _ = strings.Cut(strings.TrimPrefix(name, "-v"), "[")
				mark(strings.TrimSuffix(name, "+"))
			}
		}
		return true
	})
	return unclear
}

// exportsFunction notes an option such as -f of export and declare. A child
// shell can then call the function with any arguments.
func (w *walker) exportsFunction(option value) {
	if w.functions != nil && strings.HasPrefix(option.prefix, "-") && strings.Contains(option.text, "f") {
		w.functions.indirect = true
	}
}

func (w *walker) operandValues(word *syntax.Word) []value {
	if word == nil || !strings.Contains(evalWord(word).text, "=") {
		return nil
	}
	var values []value
	for _, fields := range w.expandWords([]*syntax.Word{word}) {
		values = append(values, fields...)
	}
	return values
}

// wordCode is the code text of an assigned value, which is never split.
func (w *walker) wordCode(word *syntax.Word) *codeText {
	c := &codeText{mentions: w.mentions(word)}
	c.texts = w.partsText(word.Parts, func(p syntax.WordPart) ([][]fieldPart, bool) {
		return w.fieldParts([]syntax.WordPart{p}, true)
	}, false)
	for _, text := range c.texts {
		c.uncertain = c.uncertain || strings.Contains(text, unknownField)
	}
	c.texts = append(c.texts, w.substTexts(word)...)
	return c
}

// operandsCode checks NAME=value operands, as env, sudo and export take them.
func (w *walker) operandsCode(args []value, ctx gitContext) *finding {
	if !w.inference {
		return nil
	}
	for _, a := range args {
		name, _, ok := strings.Cut(a.prefix, "=")
		name = strings.TrimSuffix(name, "+")
		if !ok || !isCodeVar(name) {
			continue
		}
		c := w.valueCode(a)
		for i, text := range c.texts {
			if _, val, ok := strings.Cut(text, "="); ok && i == 0 {
				c.texts[i] = val
			}
		}
		if f := w.varCode(name, c, a.word, ctx); f != nil {
			return f
		}
		if appends := strings.HasPrefix(a.prefix, name+"+="); appends || usesVar(a.word, name) {
			if f := w.appendedCode(name, appends); f != nil {
				return f
			}
		}
	}
	return nil
}

// printfTargets are the words that can name the variable printf writes. Its
// options come before the format, and the last -v counts.
func printfTargets(args []value) []value {
	var targets []value
	for len(args) > 0 {
		switch {
		case !args[0].known:
			return append(targets, args...) // It can be -v.
		case args[0].text == "-v" && len(args) > 1:
			targets = append(targets, args[1])
			if !args[1].known {
				return append(targets, args...)
			}
			args = args[2:]
		case strings.HasPrefix(args[0].text, "-v"):
			targets = append(targets, args[0])
			args = args[1:]
		default:
			return targets
		}
	}
	return targets
}

// writesCodeVar asks when a command such as read or printf -v writes one of
// these variables and the command text mentions a push.
func (w *walker) writesCodeVar(args []value) *finding {
	for _, a := range args {
		name, _, _ := strings.Cut(strings.TrimPrefix(a.text, "-v"), "[")
		if a.known && isCodeVar(name) && (w.base.inputMentions() || w.file != nil && w.mentions(stmtNodes(w.file.Stmts)...)) {
			return &finding{Rule: "code-mentions-push", Detail: "text that mentions a push can reach " + name}
		}
	}
	return nil
}

// declaredCode checks the operands of a declaration, and a name reference to a
// variable whose value is run.
func (w *walker) declaredCode(x *syntax.DeclClause) *finding {
	if !w.inference {
		return nil
	}
	reference := x.Variant.Value == "nameref"
	for _, a := range x.Args {
		if a.Naked && a.Value != nil {
			if w.functions != nil {
				for _, fields := range w.expandWords([]*syntax.Word{a.Value}) {
					for _, field := range fields {
						w.exportsFunction(field)
					}
				}
			}
			t := evalWord(a.Value).text
			reference = reference || strings.HasPrefix(t, "-") && strings.Contains(t, "n")
		} else if reference && a.Value != nil {
			if f := w.writesCodeVar([]value{evalWord(a.Value)}); f != nil {
				return f
			}
		}
	}
	return nil
}

// loopCode checks the items of a loop over a variable whose value is run.
func (w *walker) loopCode(x *syntax.WordIter) *finding {
	if !w.inference || x.Name == nil || !isCodeVar(x.Name.Value) {
		return nil
	}
	for _, item := range x.Items {
		if f := w.varCode(x.Name.Value, w.wordCode(item), item, w.base); f != nil {
			return f
		}
	}
	return nil
}

// defaultCode checks ${NAME:=value} for such a variable.
func (w *walker) defaultCode(x *syntax.ParamExp) *finding {
	if !w.inference || x.Param == nil || !isCodeVar(x.Param.Value) || x.Exp.Word == nil ||
		x.Exp.Op != syntax.AssignUnset && x.Exp.Op != syntax.AssignUnsetOrNull {
		return nil
	}
	return w.varCode(x.Param.Value, w.wordCode(x.Exp.Word), x.Exp.Word, w.base)
}

// Git settings whose value Git runs, by first and last part of the key.
var gitCodeKeys = map[string]map[string]bool{
	"core":        set("pager", "editor", "sshcommand", "askpass", "fsmonitor", "gitproxy", "alternaterefscommand"),
	"sequence":    set("editor"),
	"credential":  set("helper"),
	"diff":        set("external", "command", "textconv"),
	"difftool":    set("cmd"),
	"mergetool":   set("cmd"),
	"merge":       set("driver"),
	"filter":      set("clean", "smudge", "process"),
	"interactive": set("difffilter"),
	"browser":     set("cmd"),
	"man":         set("cmd"),
	"guitool":     set("cmd"),
	"trailer":     set("command", "cmd"),
	"gpg":         set("program", "defaultkeycommand"),
	"uploadpack":  set("packobjectshook"),
	"submodule":   set("update"),
	"hook":        set("command"),
	"tar":         set("command"),
	"remote":      set("uploadpack", "receivepack"),
}

func isGitCodeKey(key string) bool {
	section, rest, ok := strings.Cut(strings.ToLower(key), ".")
	return ok && (section == "pager" || gitCodeKeys[section][rest[strings.LastIndexByte(rest, '.')+1:]])
}

// settingCode checks a Git setting that names a command. A leading ! marks a
// shell command in some of them.
func (w *walker) settingCode(c *codeText, ctx gitContext) *finding {
	trimmed := *c
	trimmed.texts = nil
	for _, text := range c.texts {
		trimmed.texts = append(trimmed.texts, strings.TrimPrefix(text, "!"))
	}
	return w.laterCode(&trimmed, bash, ctx)
}

// gitSetting checks a key=value parameter of Git, as -c takes it.
func (w *walker) gitSetting(v value, ctx gitContext) *finding {
	if !w.inference {
		return nil
	}
	key, _, eq := strings.Cut(v.prefix, "=")
	if eq && !isGitCodeKey(key) {
		return nil
	}
	c := w.valueCode(v)
	if !eq {
		if c.uncertain && c.mentions {
			return &finding{Rule: "code-mentions-push", Detail: "an unknown git setting that mentions a push"}
		}
		return nil
	}
	_, c.texts[0], _ = strings.Cut(c.texts[0], "=")
	return w.settingCode(c, ctx)
}

// configEnv checks --config-env=KEY=VARIABLE.
func (w *walker) configEnv(v value, ctx gitContext) *finding {
	key, name, _ := strings.Cut(v.text, "=")
	if !w.inference || v.known && !isGitCodeKey(key) {
		return nil
	}
	c := &codeText{texts: w.constants[name]}
	if f := w.settingCode(c, ctx); f != nil {
		return f
	}
	if len(c.texts) == 0 && w.file != nil && w.mentions(stmtNodes(w.file.Stmts)...) {
		return &finding{Rule: "code-mentions-push", Detail: "a git setting from a variable, in a command that mentions a push"}
	}
	return nil
}

// attachedValue is what follows the first = of an option with unknown parts.
func attachedValue(a value) value {
	v := a
	_, v.prefix, _ = strings.Cut(a.prefix, "=")
	_, v.text, _ = strings.Cut(a.text, "=")
	if a.marked != "" {
		_, v.marked, _ = strings.Cut(a.marked, "=")
	}
	return v
}

// optionCode checks a global option of Git that can set a command.
func (w *walker) optionCode(name string, v value, ctx gitContext) *finding {
	switch name {
	case "-c":
		return w.gitSetting(v, ctx)
	case "--config-env":
		return w.configEnv(v, ctx)
	}
	return nil
}

func (w *walker) configParameters(raw string, ctx gitContext) *finding {
	params, ok := configFromEnv([]gitEnvVar{{"GIT_CONFIG_COUNT", knownValue("")}, {"GIT_CONFIG_PARAMETERS", knownValue(raw)}})
	if !ok && mentionsPush(raw) {
		return &finding{Rule: "code-mentions-push", Detail: "unreadable git settings that mention a push"}
	}
	for _, param := range params {
		if f := w.gitSetting(knownValue(param), ctx); f != nil {
			return f
		}
	}
	return nil
}

// Options of git config that only choose where to look or how to show it, and
// the operations that write no value.
var configScopes = set("--global", "--local", "--system", "--worktree", "-z", "--null", "--name-only", "--show-origin",
	"--show-scope", "--includes")
var configReadOptions = set("--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool",
	"-l", "--list", "--unset", "--unset-all", "--remove-section", "--rename-section")
var configReadCommands = set("get", "list", "unset", "remove-section", "rename-section")

// readsConfig reports a git config command that writes no value. Before the
// operation only options without a value of their own may come, because --get
// can also be the value of an option.
func readsConfig(args []value) bool {
	for _, a := range args {
		if !a.known || !configScopes[a.text] {
			// Git refuses a second operation after this one.
			return a.known && (configReadCommands[a.text] || configReadOptions[a.text])
		}
	}
	return false
}

// writtenSettings checks the settings a Git subcommand writes: git config KEY
// VALUE, also for aliases, and the -c option of clone and others.
func (w *walker) writtenSettings(sub string, args []value, ctx gitContext) *finding {
	if !w.inference || sub != "config" && sub != "clone" && sub != "submodule" || sub == "config" && readsConfig(args) {
		return nil
	}
	for i, a := range args[:max(len(args)-1, 0)] {
		next := args[i+1]
		if sub != "config" {
			if a.known && (a.text == "-c" || a.text == "--config") {
				if f := w.gitSetting(next, ctx); f != nil {
					return f
				}
			}
			continue
		}
		alias := a.known && strings.HasPrefix(strings.ToLower(a.text), "alias.")
		if !alias && !(a.known && isGitCodeKey(a.text)) {
			continue
		}
		c := w.valueCode(next)
		if alias {
			for i, text := range c.texts {
				if !strings.HasPrefix(text, "!") {
					c.texts[i] = "git " + text
				}
			}
		}
		if f := w.settingCode(c, ctx); f != nil {
			return f
		}
	}
	for _, a := range args {
		if text, ok := strings.CutPrefix(a.text, "--config="); ok && a.known && sub == "clone" {
			if f := w.gitSetting(knownValue(text), ctx); f != nil {
				return f
			}
		}
	}
	return nil
}
