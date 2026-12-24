package main

import (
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
		if mentionsPush(text) && !parses(text, d) {
			return &finding{Rule: "code-mentions-push", Detail: "code that mentions a push and does not parse"}
		}
	}
	return nil
}

// trap reads the code operand of trap, for any signal.
func (w *walker) trap(args []value, ctx gitContext) *finding {
	for _, a := range args {
		if a.known && a.text == "--" {
			continue
		}
		if a.known && strings.HasPrefix(a.text, "-") {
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
