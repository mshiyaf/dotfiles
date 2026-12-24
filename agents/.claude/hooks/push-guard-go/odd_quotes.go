package main

import (
	"regexp"
	"strings"
)

// A program that an inherited variable supplies, as in $g push, is allowed: no
// text says that it is git. push-guard.py allowed it too, but denied every command
// whose quotes it could not read, such as $g push # don't. The guard must not
// allow a push it used to deny, so the two together ask: quotes that push-guard.py
// could not read (inspection.oddQuotes), and a program or a piece of shell code
// that comes from a variable (inspection.inherited).

func (in *inspection) inheritedPush() *finding {
	if !in.oddQuotes || !in.inherited {
		return nil
	}
	return &finding{Rule: "inherited-program", Detail: "a variable supplies a program or code, in a command with unpaired quotes (in a comment, a here-document or $'...') or an empty argument"}
}

// quotesUnreadable reports whether push-guard.py's tokenizer, which knows neither
// comments nor escapes in $'...', finds a quote in text that does not close.
func quotesUnreadable(text string, depth int) bool {
	if depth > maxDepth {
		return true
	}
	text = withoutHeredocs(text)
	kept, codes := withoutSubstitutions(text)
	// Its older reading keeps the substitutions in the text.
	if emptyBeforeExpansion.MatchString(text) || !quotesClose(kept) || !quotesClose(ansiQuotes.ReplaceAllString(text, "''")) {
		return true
	}
	for _, code := range codes {
		if quotesUnreadable(code, depth+1) {
			return true
		}
	}
	return false
}

// emptyBeforeExpansion matches ""$x, whose empty part push-guard.py lost.
var emptyBeforeExpansion = regexp.MustCompile(`(?:^|\s)(?:""|'')\$`)

// ansiQuotes matches $'...' up to its first apostrophe, escaped or not.
var ansiQuotes = regexp.MustCompile(`\$'[^']*'`)

func quotesClose(text string) bool {
	text = strings.ReplaceAll(text, "\\\n", "")
	quote := byte(0)
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '\\' && quote != '\'':
			if i++; i == len(text) {
				return false
			}
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"':
			quote = c
		}
	}
	return quote == 0
}

var heredocStart = regexp.MustCompile(`<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z0-9_.-]+))`)

// withoutHeredocs cuts out the bodies of here-documents, line by line.
func withoutHeredocs(text string) string {
	lines := strings.Split(text, "\n")
	var kept []string
	for i := 0; i < len(lines); {
		line := lines[i]
		kept = append(kept, line)
		i++
		for at := 0; ; {
			m := heredocStart.FindStringSubmatchIndex(line[at:])
			if m == nil {
				break
			}
			start, end := at+m[0], at+m[1]
			if start > 0 && line[start-1] == '<' || start+2 < len(line) && line[start+2] == '<' {
				at = start + 1 // A here-string.
				continue
			}
			delimiter := ""
			for g := 4; g < len(m); g += 2 {
				if m[g] >= 0 {
					delimiter = line[at+m[g] : at+m[g+1]]
				}
			}
			tabs := m[2] < m[3]
			for i < len(lines) {
				body := lines[i]
				i++
				if tabs {
					body = strings.TrimLeft(body, "\t")
				}
				if body == delimiter {
					break
				}
			}
			at = end
		}
	}
	return strings.Join(kept, "\n")
}

// withoutSubstitutions takes the code of $(...) and backquotes out of text, and
// empties $'...'.
func withoutSubstitutions(text string) (string, []string) {
	var kept strings.Builder
	var codes []string
	double := false
	for i := 0; i < len(text); {
		rest := text[i:]
		switch {
		case rest[0] == '\\':
			end := min(2, len(rest))
			kept.WriteString(rest[:end])
			i += end
		case rest[0] == '"':
			double = !double
			kept.WriteByte('"')
			i++
		case rest[0] == '\'' && !double:
			end := quotedEnd(rest, 0)
			kept.WriteString(rest[:end])
			i += end
		case strings.HasPrefix(rest, "$'") && !double:
			kept.WriteString("''")
			i += quotedEnd(rest, 1)
		case strings.HasPrefix(rest, "$("):
			depth, j := 1, 2
			for j < len(rest) && depth > 0 {
				switch rest[j] {
				case '\'':
					j = quotedEnd(rest, j)
					continue
				case '(':
					depth++
				case ')':
					depth--
				}
				j++
			}
			end := j
			if depth == 0 {
				end--
			}
			codes = append(codes, rest[2:end])
			i += j
		case rest[0] == '`':
			end := strings.IndexByte(rest[1:], '`')
			if end < 0 {
				codes = append(codes, rest[1:])
				i = len(text)
				break
			}
			codes = append(codes, rest[1:1+end])
			i += end + 2
		default:
			kept.WriteByte(rest[0])
			i++
		}
	}
	return kept.String(), codes
}

// quotedEnd is the index after the single quote that closes the one at start.
func quotedEnd(text string, start int) int {
	if end := strings.IndexByte(text[start+1:], '\''); end >= 0 {
		return start + 1 + end + 1
	}
	return len(text)
}

// emptyOption reports an empty word where a shell would look for its next option,
// which push-guard.py could not read either.
func emptyOption(args []value) bool {
	for _, a := range args {
		if a.known && a.text == "" {
			return true
		}
		if a.prefix == "" || a.prefix[0] != '-' && a.prefix[0] != '+' {
			return false
		}
	}
	return false
}
