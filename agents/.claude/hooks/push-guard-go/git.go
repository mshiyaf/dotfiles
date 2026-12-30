package main

import (
	"maps"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

type gitContext struct {
	// Only known repository selectors are passed to the trusted git reader.
	selectors    []string
	config       []string
	env          []gitEnvVar
	aliasDepth   int
	uncertain    bool
	shellChanged bool
	// What code run by this command starts with (code_input.go).
	input       *codeInput
	vars        constants
	args        []value         // positional parameters, for the next parse only
	interactive bool            // the shell may treat # as an ordinary character
	generated   bool            // the code may hold unknownField
	shellText   bool            // a local shell reads the code, which can have unknown parts
	elsewhere   bool            // hc or ssh runs the code; push-guard.py did not read it (odd_quotes.go)
	unclear     map[string]bool // code variables with values that vars does not hold
	aliases     []shellAlias
	ownPrinters bool // a function may replace echo or printf
	aliasesDone bool // the text of the next parse has its aliases replaced
	// The text of the next parse defines the functions of zsh's functions table.
	functionsDone bool
	evalRounds    int // how often the text of the next parse had its evals of literal words replaced
}

type gitEnvVar struct {
	name string
	val  value
}

func (ctx gitContext) withAssignments(assignments []*syntax.Assign) gitContext {
	for _, a := range assignments {
		if a.Name != nil {
			ctx = ctx.withEnv(a.Name.Value, literalAssignment(a))
		}
	}
	return ctx
}

func knownOrUnknown(text string, known bool) value {
	if known {
		return knownValue(text)
	}
	return value{}
}

func (ctx gitContext) withEnv(name string, val value) gitContext {
	switch name {
	case "HOME", "PATH", "XDG_CONFIG_HOME", "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE",
		"GIT_EXEC_PATH", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_CONFIG",
		"GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM":
		ctx.uncertain = true
	default:
		if configParameterVar(name) {
			ctx.env = appendCopy(ctx.env, gitEnvVar{name, val})
		} else if strings.HasPrefix(name, "GIT_CONFIG_") {
			ctx.uncertain = true
		}
	}
	return ctx
}

func configParameterVar(name string) bool {
	return name == "GIT_CONFIG_PARAMETERS" || name == "GIT_CONFIG_COUNT" ||
		strings.HasPrefix(name, "GIT_CONFIG_KEY_") || strings.HasPrefix(name, "GIT_CONFIG_VALUE_")
}

func appendCopy[T any](old []T, elts ...T) []T {
	return append(old[:len(old):len(old)], elts...)
}

type gitOption struct {
	arity int
	path  bool
}

const (
	gitFlag = iota
	gitValue
	gitOptionalValue
)

var gitOptions = map[string]gitOption{
	"-C": {gitValue, true}, "-c": {gitValue, false},
	"--git-dir": {gitValue, true}, "--work-tree": {gitValue, true},
	"--namespace": {gitValue, true}, "--super-prefix": {gitValue, false},
	"--attr-source": {gitValue, false}, "--config-env": {gitValue, false},
	"--exec-path": {gitOptionalValue, false}, "--shallow-file": {gitOptionalValue, false},
	"-p": {}, "--paginate": {}, "-P": {}, "--no-pager": {}, "--no-replace-objects": {},
	"--no-lazy-fetch": {}, "--no-optional-locks": {}, "--no-advice": {}, "--bare": {},
	"--html-path": {}, "--man-path": {}, "--info-path": {}, "--literal-pathspecs": {},
	"--glob-pathspecs": {}, "--noglob-pathspecs": {}, "--icase-pathspecs": {},
	"--version": {}, "-v": {}, "--help": {}, "-h": {},
}

// gitValueOptions are the options that can take the next word, in a fixed order
// so that an unknown option word is read the same way on every run.
var gitValueOptions = slices.DeleteFunc(slices.Sorted(maps.Keys(gitOptions)), func(opt string) bool {
	return gitOptions[opt].arity == gitFlag
})

func unknownGitSubcommand() *finding {
	return &finding{Rule: "git-unknown-subcommand", Detail: "a git option or subcommand that can expand to a publishing command"}
}

func (w *walker) git(args []value, ctx gitContext, aliasDepth int) *finding {
	return w.gitOptions(args, ctx, aliasDepth, 0)
}

func (w *walker) gitOptions(args []value, ctx gitContext, aliasDepth, branches int) *finding {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a.limited {
			return unknownGitSubcommand()
		}
		if !a.known {
			if a.multi || !strings.HasPrefix(a.prefix, "-") {
				return unknownGitSubcommand()
			}
			if splitsAgain(a) {
				if ctx.shellText {
					return gitOptionFields()
				}
				w.inspection.inherited = true
			}
			name, _, attached := strings.Cut(a.prefix, "=")
			if attached {
				if f := w.optionCode(name, attachedValue(a), ctx); f != nil {
					return f
				}
				ctx = ctx.withOption(name, value{})
				continue
			}
			// A one-field expansion starting with "-" cannot be a
			// subcommand. Check it as both a flag and a consuming option.
			ctx.uncertain = true
			for _, opt := range gitValueOptions {
				// The baseline only reads the literal spelling both ways.
				if !w.inference && opt == "--shallow-file" {
					continue
				}
				if strings.HasPrefix(opt, a.prefix) {
					if f := w.gitOptionValue(args, i, ctx, opt, aliasDepth, branches); f != nil {
						return f
					}
					break
				}
			}
			continue
		}
		t := a.text
		if !strings.HasPrefix(t, "-") || t == "-" {
			return w.gitSubcommand(t, args[i+1:], ctx, aliasDepth)
		}
		if t == "--" {
			if i+1 == len(args) {
				return nil
			}
			if !args[i+1].known {
				return unknownGitSubcommand()
			}
			return w.gitSubcommand(args[i+1].text, args[i+2:], ctx, aliasDepth)
		}
		name, val, attached := strings.Cut(t, "=")
		opt := gitOptions[name]
		if attached {
			if f := w.optionCode(name, knownValue(val), ctx); f != nil {
				return f
			}
			ctx = ctx.withOption(name, knownValue(val))
			continue
		}
		switch opt.arity {
		case gitOptionalValue:
			if f := w.gitOptionValue(args, i, ctx, name, aliasDepth, branches); f != nil {
				return f
			}
		case gitValue:
			if i+1 >= len(args) {
				return nil
			}
			i++
			v := args[i]
			if splitsAgain(v) {
				if ctx.shellText {
					return gitOptionFields()
				}
				w.inspection.inherited = true
			}
			if v.multi || v.brace {
				if !opt.path || !w.oneFolder(v) {
					return gitOptionFields()
				}
			}
			w.inspection.oldDenial = w.inspection.oldDenial || opt.path && folderFromVariable(v)
			if f := w.optionCode(name, v, ctx); f != nil {
				return f
			}
			ctx = ctx.withOption(name, v)
		default:
			if t == "--bare" {
				ctx.selectors = appendCopy(ctx.selectors, t)
			}
		}
	}
	return nil
}

// splitsAgain reports a word with an unknown part outside quotes that the outer
// shell put into the code: in bash -c "git -C $x log" the inner shell splits it.
func splitsAgain(v value) bool {
	return v.word != nil && slices.ContainsFunc(v.word.Parts, func(p syntax.WordPart) bool {
		x, ok := p.(*syntax.ParamExp)
		return ok && x.Param != nil && x.Param.Value == unknownMark
	})
}

func gitOptionFields() *finding {
	return &finding{Rule: "git-option-fields", Detail: "a git option value can split into several fields"}
}

func (w *walker) gitOptionValue(args []value, i int, ctx gitContext, name string, aliasDepth, branches int) *finding {
	if i+1 >= len(args) {
		return nil
	}
	v := args[i+1]
	if v.multi || v.brace {
		return gitOptionFields()
	}
	if branches >= 6 {
		return &finding{Rule: "word-limit", Detail: "too many possible git option positions"}
	}
	if f := w.optionCode(name, v, ctx); f != nil {
		return f
	}
	return w.gitOptions(args[i+2:], ctx.withOption(name, v), aliasDepth, branches+1)
}

func (ctx gitContext) withOption(name string, v value) gitContext {
	if len(ctx.selectors)+len(ctx.config) >= maxFieldChoices {
		ctx.uncertain = true
		return ctx
	}
	switch {
	case gitOptions[name].path:
		if !v.known {
			ctx.uncertain = true
		} else if name == "-C" {
			ctx.selectors = appendCopy(ctx.selectors, name, v.text)
		} else {
			ctx.selectors = appendCopy(ctx.selectors, name+"="+v.text)
		}
	case name == "-c":
		if !v.known {
			// A known unrelated key such as user.name cannot define an alias.
			key, _, eq := strings.Cut(v.prefix, "=")
			if !eq || configAffectsAliases(key) {
				ctx.uncertain = true
			}
		} else {
			key, _, _ := strings.Cut(v.text, "=")
			if configAffectsAliases(key) {
				ctx.config = appendCopy(ctx.config, v.text)
			}
		}
	case name == "--config-env":
		key, _, eq := strings.Cut(v.text, "=")
		if !v.known || !eq || configAffectsAliases(key) {
			ctx.uncertain = true
		}
	case name == "--exec-path":
		ctx.uncertain = true
	}
	return ctx
}

func configAffectsAliases(key string) bool {
	key = strings.ToLower(key)
	return strings.HasPrefix(key, "alias.") || strings.HasPrefix(key, "include.") || strings.HasPrefix(key, "includeif.") || strings.HasPrefix(key, "remote.") && strings.HasSuffix(key, ".url")
}

var gitPushNames = set("push", "git-push", "send-pack", "http-push")

func (w *walker) gitSubcommand(sub string, rest []value, ctx gitContext, aliasDepth int) *finding {
	if gitPushNames[sub] {
		return pushFound("git " + sub)
	}
	if f := gitFamilyPush(sub, rest); f != nil {
		return f
	}
	if f := w.writtenSettings(sub, rest, ctx); f != nil {
		return f
	}
	if w.inference {
		if f := morePublishing(sub, rest); f != nil {
			return f
		}
		if sub == "for-each-repo" {
			return w.forEachRepo(rest, ctx, aliasDepth)
		}
	}
	if knownGitCommands[sub] {
		return nil
	}
	if aliasDepth >= maxAliasDepth {
		return &finding{Rule: "git-alias-depth", Detail: "git aliases nested too deep"}
	}

	alias, found, ok := w.resolveAlias(ctx, sub)
	if !ok {
		return &finding{Rule: "git-alias-unknown", Detail: "could not resolve git alias " + truncate(sub, 80)}
	}
	if !found {
		return nil
	}
	if strings.HasPrefix(alias, "!") {
		ctx.aliasDepth = aliasDepth + 1
		return w.inspection.walkSource(strings.TrimPrefix(alias, "!"), bash, true, w.depth+1, w.childContext(ctx), rest)
	}
	words, ok := splitGitAlias(alias)
	if !ok || len(words) == 0 {
		return &finding{Rule: "git-alias-unknown", Detail: "could not parse git alias " + truncate(sub, 80)}
	}
	return w.git(append(words, rest...), ctx, aliasDepth+1)
}

// forEachRepo reads the Git arguments that for-each-repo runs in each
// repository of a list, whose aliases are unknown.
func (w *walker) forEachRepo(args []value, ctx gitContext, aliasDepth int) *finding {
	ctx.shellChanged = true
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a.known && a.text == "--config" {
			i++
			if i < len(args) && args[i].multi {
				return unknownGitSubcommand()
			}
			continue
		}
		if a.known && (a.text == "--keep-going" || a.text == "--no-keep-going") || strings.HasPrefix(a.prefix, "--config=") && !a.multi {
			continue
		}
		if a.known && a.text == "--" {
			return w.git(args[i+1:], ctx, aliasDepth)
		}
		return w.git(args[i:], ctx, aliasDepth)
	}
	return nil
}

// Git's non-shell aliases split on ASCII whitespace, with quotes and
// backslashes, but do not have shell expansions.
func splitGitAlias(s string) ([]value, bool) {
	var fields []value
	var word strings.Builder
	var quote byte
	started := false
	flush := func() {
		if started {
			fields = append(fields, knownValue(word.String()))
			word.Reset()
			started = false
		}
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quote == 0 && strings.ContainsRune(" \t\r\n\f\v", rune(c)):
			flush()
		case c == quote:
			quote = 0
		case quote == 0 && (c == '\'' || c == '"'):
			quote, started = c, true
		case c == '\\' && quote != '\'':
			i++
			if i == len(s) {
				return nil, false
			}
			word.WriteByte(s[i])
			started = true
		case c == '$':
			// Retain the conservative reading of an expansion in alias text.
			return nil, false
		default:
			word.WriteByte(c)
			started = true
		}
	}
	flush()
	return fields, quote == 0
}

// These external commands have distinct subcommands. Keep them separate from
// built-ins so an explicit alias of the same name is still inspected.
var knownExternalGitCommands = set("lfs", "subtree", "svn", "flow")

// Built-in commands cannot be replaced by Git aliases.
var knownGitCommands = set(strings.Fields(`
	add am annotate apply archive backfill bisect blame branch bugreport bundle
	cat-file check-attr check-ignore check-mailmap check-ref-format checkout
	checkout-index cherry cherry-pick clean clone column commit commit-graph
	commit-tree config count-objects credential credential-cache
	credential-cache--daemon credential-store describe diagnose diff diff-files
	diff-index diff-pairs diff-tree difftool fast-export fast-import fetch
	fetch-pack fmt-merge-msg for-each-ref for-each-repo format-patch
	fsck fsck-objects fsmonitor--daemon gc get-tar-commit-id grep hash-object
	help history hook index-pack init init-db interpret-trailers last-modified
	log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base
	merge-file merge-index merge-ours merge-recursive merge-tree mktag mktree
	multi-pack-index mv name-rev notes pack-objects pack-refs patch-id
	prune prune-packed pull range-diff read-tree rebase receive-pack reflog refs
	remote remote-ext remote-fd repack replace replay rerere reset restore rev-list
	rev-parse revert rm shortlog show show-branch show-index show-ref sparse-checkout
	stash status stripspace submodule--helper switch symbolic-ref tag
	unpack-file unpack-objects update-index update-ref update-server-info upload-archive
	upload-archive--writer upload-pack var verify-commit verify-pack verify-tag version
	whatchanged worktree write-tree
`)...)
