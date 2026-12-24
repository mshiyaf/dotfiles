package main

import (
	"maps"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Shell aliases of the command text. The shell puts an alias's value in the
// place of its name before it parses the command, so the guard does the same
// and reads the new text beside the original one.

type shellAlias struct {
	name, value string // the value may hold unknownField
	global      bool   // zsh's alias -g, replaced anywhere
}

const maxAliases = 64

// maxAliasReadings bounds the texts that aliasCode builds; more asks.
const maxAliasReadings = 64

// precommands can come before a command word that the shell still looks up.
var precommands = set("builtin", "command", "exec", "noglob", "nocorrect", "coproc", "-", "time")

// collectAliases finds the aliases the nodes define, also inside eval. More
// than maxAliases of them means that some are missing.
func (w *walker) collectAliases(root syntax.Node, depth int) []shellAlias {
	var found []shellAlias
	add := func(a shellAlias) {
		if a.name != "" && len(found) <= maxAliases && !slices.Contains(found, a) {
			found = append(found, a)
		}
	}
	syntax.Walk(root, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.CallExpr:
			if !slices.ContainsFunc(x.Args, func(word *syntax.Word) bool {
				t := evalWord(word).text
				return t == "alias" || t == "eval" || t == "source" || t == "."
			}) {
				break
			}
			for _, args := range w.expandWords(x.Args) {
				for len(args) > 0 && args[0].known && precommands[args[0].text] {
					args = args[1:]
				}
				if len(args) == 0 {
					continue
				}
				inside := func(code string) {
					if depth >= maxPrintDepth {
						return
					}
					for _, s := range stmtsBeforeError(code, w.dialect) {
						for _, a := range w.collectAliases(s, depth+1) {
							add(a)
						}
					}
				}
				switch args[0].text {
				case "source", ".":
					for _, a := range args[1:] {
						if x := wordProcSubst(a.word); x != nil {
							for _, text := range w.printedCode(stmtNodes(x.Stmts)) {
								inside(text)
							}
						}
					}
				case "alias":
					global := false
					for _, a := range args[1:] {
						if a.known && strings.HasPrefix(a.text, "-") {
							global = global || strings.Contains(a.text, "g")
							continue
						}
						if name, val, ok := strings.Cut(a.code(), "="); ok {
							add(shellAlias{name, val, global})
						}
					}
				case "eval":
					code := make([]string, len(args)-1)
					for i, a := range args[1:] {
						code[i] = a.code()
					}
					inside(strings.Join(code, " "))
				}
			}
		case *syntax.Assign:
			// The tables of bash and zsh.
			if x.Name == nil || x.Name.Value != "BASH_ALIASES" && x.Name.Value != "aliases" && x.Name.Value != "galiases" {
				break
			}
			define := func(index syntax.ArithmExpr, word *syntax.Word) {
				if name, ok := index.(*syntax.Word); ok && word != nil {
					for _, val := range w.wordCode(word).texts {
						add(shellAlias{evalWord(name).text, val, x.Name.Value == "galiases"})
					}
				}
			}
			define(x.Index, x.Value)
			if x.Array != nil {
				for i, e := range x.Array.Elems {
					define(e.Index, e.Value)
					// zsh also takes a list of names and values.
					if i%2 == 1 && e.Index == nil && x.Array.Elems[i-1].Index == nil {
						define(x.Array.Elems[i-1].Value, e.Value)
					}
				}
			}
		}
		return true
	})
	return found
}

// aliasCode checks the values of this text's aliases on their own, and the text
// with every alias replaced.
func (w *walker) aliasCode(src string, base gitContext) *finding {
	defined := w.collectAliases(w.file, 0)
	if len(defined) > maxAliases {
		return tooManyAliases()
	}
	for _, a := range defined {
		c := &codeText{texts: []string{a.value}}
		if f := w.laterCode(c, w.dialect, w.base); f != nil {
			return f
		}
	}
	// Children of this shell keep its aliases.
	w.base.aliases = appendCopy(base.aliases, defined...)
	if len(w.base.aliases) == 0 || base.aliasesDone {
		return nil
	}
	r := aliasReader{w: w, byName: map[string][]shellAlias{}, walked: map[string]bool{src: true}}
	for _, a := range w.base.aliases {
		if !slices.Contains(r.byName[a.name], a) {
			r.byName[a.name] = append(r.byName[a.name], a)
		}
	}
	base.aliases, base.aliasesDone, base.generated = w.base.aliases, true, true
	r.base = base
	return r.read(src, map[string]int{}, map[string]int{})
}

func tooManyAliases() *finding {
	return &finding{Rule: "word-limit", Detail: "too many shell aliases or definitions of one"}
}

// aliasReader reads a text with its aliases replaced. An alias can have several
// definitions, and which one a use gets depends on when it runs, so each
// combination of definitions is a reading of its own.
type aliasReader struct {
	w      *walker
	base   gitContext
	byName map[string][]shellAlias
	walked map[string]bool
	steps  int
}

// read replaces the aliases in text once and goes on with the result, since a
// value can use others. chosen holds the definition of each name in this
// reading, rounds how often the name was replaced: an alias such as
// ls='ls -F' names itself, which the shell does not replace again.
func (r *aliasReader) read(text string, chosen, rounds map[string]int) *finding {
	if r.steps++; r.steps > maxAliasReadings {
		return tooManyAliases()
	}
	next, used, open := r.expand(text, chosen, rounds)
	if open != "" {
		for i := range r.byName[open] {
			with := maps.Clone(chosen)
			with[open] = i
			if f := r.read(text, with, rounds); f != nil {
				return f
			}
		}
		return nil
	}
	if next == text {
		return nil
	}
	if len(next) > 2*maxFieldBytes {
		return &finding{Rule: "word-limit", Detail: "shell aliases expand to too much text"}
	}
	if !r.walked[next] {
		r.walked[next] = true
		if unreadPush(next, r.w.dialect) {
			return &finding{Rule: "code-mentions-push", Detail: "an alias that mentions a push and does not parse"}
		}
		if f := r.w.inspection.walkSource(next, r.w.dialect, false, r.w.depth+1, r.base, nil); f != nil {
			return f
		}
	}
	rounds = maps.Clone(rounds)
	for name := range used {
		rounds[name]++
	}
	return r.read(next, chosen, rounds)
}

// expand replaces each alias name in command position once. open is a used name
// with several definitions of which none is chosen yet.
func (r *aliasReader) expand(src string, chosen, rounds map[string]int) (text string, used map[string]bool, open string) {
	d := r.w.dialect
	type edit struct {
		span
		value string
	}
	var edits []edit
	used = map[string]bool{}
	replace := func(word *syntax.Word, global bool) (value string, ok bool) {
		name := word.Lit()
		defs := r.byName[name]
		at := span{int(word.Pos().Offset()), int(word.End().Offset())}
		if len(defs) == 0 || rounds[name] >= maxAliasDepth || at.start < 0 || at.end > len(src) || src[at.start:at.end] != name ||
			!slices.ContainsFunc(defs, func(a shellAlias) bool { return a.global == global }) {
			return "", false
		}
		choice, ok := chosen[name]
		if !ok && len(defs) > 1 {
			open = name
			return "", false
		}
		if defs[choice].global != global {
			return "", false
		}
		used[name] = true
		edits = append(edits, edit{at, defs[choice].value})
		return defs[choice].value, true
	}
	for _, s := range stmtsBeforeError(src, d) {
		syntax.Walk(s, func(n syntax.Node) bool {
			switch x := n.(type) {
			case *syntax.CallExpr:
				for _, word := range x.Args {
					value, ok := replace(word, false)
					// A value ending in a blank lets the next word expand too.
					if !(ok && strings.TrimRight(value, " \t") != value) && !precommands[word.Lit()] {
						break
					}
				}
			case *syntax.Word:
				replace(x, true)
			}
			return true
		})
	}
	slices.SortFunc(edits, func(a, b edit) int { return b.start - a.start })
	end := len(src)
	for _, e := range edits {
		if e.end <= end {
			src = src[:e.start] + e.value + src[e.end:]
			end = e.start
		}
	}
	return src, used, open
}
