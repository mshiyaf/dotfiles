package main

import (
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// namesInteractiveComments finds code that can turn comments off.
var namesInteractiveComments = regexp.MustCompile(`(?i)interactive_?comments|set\s+\+[a-z]*k`)

// uncommented reads the code as a shell with comments turned off does, with #
// an ordinary character. ok is false when that text does not parse.
func uncommented(src string, d dialect) (text string, ok bool) {
	parser := syntax.NewParser(syntax.Variant(d.lang()), syntax.KeepComments(true))
	for range maxFieldChoices {
		file, err := parser.Parse(strings.NewReader(src), "")
		if err != nil {
			return src, false
		}
		var at []int
		syntax.Walk(file, func(n syntax.Node) bool {
			if c, isComment := n.(*syntax.Comment); isComment {
				at = append(at, int(c.Hash.Offset()))
			}
			return true
		})
		if len(at) == 0 {
			return src, true
		}
		slices.Sort(at)
		for _, i := range slices.Backward(slices.Compact(at)) {
			src = src[:i] + `\` + src[i:]
		}
	}
	return src, false
}

// commentsOff checks the reading without comments when the code can run so.
func (in *inspection) commentsOff(src string, d dialect, depth int, base gitContext) *finding {
	if !strings.ContainsRune(src, '#') || !base.interactive && !namesInteractiveComments.MatchString(src) {
		return nil
	}
	text, ok := uncommented(src, d)
	if text == src && ok {
		return nil
	}
	if !ok {
		// The shell runs the lines before the error.
		if mentionsPush(text) {
			return &finding{Rule: "comments-off", Detail: "a comment that mentions a push may be read as code"}
		}
		return nil
	}
	return in.walkSource(text, d, false, depth, base, nil)
}

func interactiveShell(args []value) bool {
	for i, a := range args {
		if i > 0 && takesShellValue(args[i-1]) {
			continue
		}
		if a.known && !strings.HasPrefix(a.text, "-") && !strings.HasPrefix(a.text, "+") {
			return false
		}
		if !a.known || !strings.HasPrefix(a.text, "--") && strings.ContainsRune(a.text, 'i') {
			return true
		}
	}
	return false
}
