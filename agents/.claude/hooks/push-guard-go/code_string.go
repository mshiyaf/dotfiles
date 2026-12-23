package main

import (
	"slices"
	"strings"
)

// Code given as a string: the -c argument of a shell and of emulate.

// childContext passes the known variables on to code run by this shell or a
// child of it.
func (w *walker) childContext(ctx gitContext) gitContext {
	if w.inference {
		ctx.vars = w.constants
	}
	return ctx
}

// inheritConstants adds the variables of the surrounding code.
func (c constants) inheritConstants(outer constants) {
	for name, values := range outer {
		if name == "" || name == "IFS" || name == "@" {
			continue
		}
		merged := slices.Clone(c[name])
		for _, v := range values {
			if len(merged) < maxFieldChoices && !slices.Contains(merged, v) {
				merged = append(merged, v)
			}
		}
		c[name] = merged
	}
}

// unknownCode checks a code string with unknown parts, such as sh -c "$x".
func (w *walker) unknownCode(v value, d dialect, ctx gitContext) *finding {
	c := &codeText{texts: []string{v.code()}, uncertain: true}
	c.mentions = mentionsPush(v.text) || w.wordMentions(v.word) || ctx.inputMentions()
	if v.word != nil {
		c.texts = append(c.texts, w.substTexts(v.word)...)
	}
	// The unknown part can be the input, as in sh -c "$(cat)".
	return first(w.checkCode(c, d, ctx), w.inputCode(d, ctx))
}

func (w *walker) codeArgument(v value, d dialect, ctx gitContext) *finding {
	if !v.known {
		return w.unknownCode(v, d, ctx)
	}
	return w.inspection.parseAndWalk(v.text, d, true, w.depth+1, w.childContext(ctx))
}

// shellCode reads the -c argument of a shell, first with unknown positional
// parameters and then with the ones that follow the code.
func (w *walker) shellCode(code value, args []value, d dialect, ctx gitContext) *finding {
	ctx.interactive = interactiveShell(args)
	if f := first(w.startupFile(args, d, ctx), w.codeArgument(code, d, ctx)); f != nil {
		return f
	}
	for i, a := range args {
		if a.known == code.known && a.text == code.text && a.word == code.word {
			// $0 comes first.
			ctx.args = positionalValues(args[min(i+2, len(args)):])
			break
		}
	}
	if len(ctx.args) == 0 {
		return nil
	}
	return w.codeArgument(code, d, ctx)
}

func positionalValues(args []value) []value {
	if slices.ContainsFunc(args, func(a value) bool { return !a.known }) {
		return nil
	}
	return slices.Clone(args)
}

// emulate reads the code of zsh's emulate MODE -c CODE.
func (w *walker) emulate(args []value, ctx gitContext) *finding {
	for i, a := range args {
		if a.known && strings.HasPrefix(a.text, "-") && strings.HasSuffix(a.text, "c") && i+1 < len(args) {
			return w.codeArgument(args[i+1], zsh, ctx)
		}
	}
	return nil
}
