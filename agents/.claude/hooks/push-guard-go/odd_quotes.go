package main

import (
	"path"
	"regexp"
	"strings"
)

// A program that an inherited variable supplies, as in $g push, is allowed: no
// text says that it is git. push-guard.py allowed it too, but denied every command
// whose quotes it could not read, such as $g push # don't. The guard must not
// allow a push it used to deny, so two things together ask: a program or a piece
// of shell code that comes from a variable (inspection.inherited), and something
// else in the text that made push-guard.py deny (inspection.oldDenial). That is
// quotes it could not read, an array that holds a push, a glob or stray brace that
// it took for git, and git -C $x with a folder that the text shows.

func (in *inspection) inheritedPush() *finding {
	if !in.inherited {
		return nil
	}
	// Read only now, since few commands get here.
	for text := range in.sources {
		in.oldDenial = in.oldDenial || deniedBefore(text)
	}
	if !in.oldDenial {
		return nil
	}
	return &finding{Rule: "inherited-program", Detail: "a variable supplies a program or code, in a command with unpaired quotes (in a comment, a here-document or $'...'), an empty argument, or a word that could be a git push"}
}

// deniedBefore reports whether push-guard.py denied text for a reason that need
// not be a push.
func deniedBefore(text string) bool {
	if quotesUnreadable(text, 0) || heredocInQuotes(text) {
		return true
	}
	text = withoutHeredocs(text)
	if hiddenQuote.MatchString(text) || pushArray.MatchString(text) || unknownGitCommand.MatchString(text) {
		return true
	}
	for _, word := range strings.FieldsFunc(text, func(r rune) bool { return strings.ContainsRune(" \t\n;&|()`<>\"'", r) }) {
		if looksLikeGit(word) {
			return true
		}
	}
	return false
}

// hiddenQuote matches an apostrophe in a comment or escaped in $'...'. Two of
// them pair up, and hid the text between them from push-guard.py.
var hiddenQuote = regexp.MustCompile(`(?m)(?:^|\s)#[^\n]*'|\$'(?:[^'\\]|\\[^'])*\\'`)

// pushArray matches a=(git push), which push-guard.py read as a command.
var pushArray = regexp.MustCompile(`\w\+?=\([^)]*git[^)]*push`)

// unknownGitCommand matches git $x where the Go reading may see no command.
var unknownGitCommand = regexp.MustCompile(`(?:^|[\s;&|(])git\s+\$`)

// heredocInQuotes reports a here-document inside quoted code whose text holds an
// apostrophe. push-guard.py did not find where that quoted code ends.
func heredocInQuotes(text string) bool {
	quote := byte(0)
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '\\' && quote != '\'':
			i++
		case quote == 0 && (c == '\'' || c == '"'):
			quote = c
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0 && c == '<' && heredocAtStart.MatchString(text[i:]) && text[i-1] != '<':
			body := text[i:]
			return strings.Contains(body, "\n") && strings.Contains(body[strings.IndexByte(body, '\n'):], "'")
		}
	}
	return false
}

var heredocAtStart = regexp.MustCompile(`^<<-?[ \t]*['"\\\w]`)

// gitOptionVariable matches git -C $x log, in code that does not parse.
var gitOptionVariable = regexp.MustCompile(`(?:^|[\s;&|(/])git\s+-[^\n;&|]*\$`)

// looksLikeGit reports a word with a glob or a brace, such as gi? or }git, that
// push-guard.py took for git or for a command that runs its arguments.
func looksLikeGit(word string) bool {
	if misreadPush.MatchString(word) {
		return true
	}
	if !strings.ContainsAny(word, "{}?*[") || strings.ContainsAny(word, "$=") {
		return false
	}
	word = word[strings.LastIndexByte(word, '/')+1:]
	if bare := strings.NewReplacer("{", "", "}", "", "\\", "").Replace(word); bare != word {
		word = bare
		if commandWords[word] || strings.HasPrefix(word, "git-") {
			return true
		}
	}
	if !strings.ContainsAny(word, "?*[") || strings.Trim(bracketGlob.ReplaceAllString(word, ""), "?*") == "" || word == "git-*" {
		return false // Such a pattern matches anything.
	}
	for _, name := range [...]string{"git", "git-push"} {
		if matches, err := path.Match(word, name); matches && err == nil {
			return true
		}
	}
	return false
}

var bracketGlob = regexp.MustCompile(`\[[^\]]*\]`)

// misreadPush matches push% or push:x, which git refuses, and {push,x}.
var misreadPush = regexp.MustCompile(`^(?:git-)?push[!%:\]]|^\{(?:.*,)?(?:git|push)(?:,.*)?\}$|^pu[\]\[{}:]+sh`)

var commandWords = set("git", "push", "command", "builtin", "eval", "bash", "sh", "zsh", "env", "sudo", "exec", "su")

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
