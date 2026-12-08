// Command push-guard is the Go reading of the push guard: it parses a shell
// command with mvdan.cc/sh and walks the syntax tree for any `git push`.
//
// It reads a tool-call hook payload (JSON) on stdin and prints exactly one line:
// "allow", or a PreToolUse hook decision (JSON) that denies or asks. Anything
// else, a non-zero exit or a timeout is treated as a deny by push-guard.sh.
//
// Usage: push-guard [--decision ask|deny] [--dialect bash|zsh|both] [--python allow|push|error]
//
// --python is the Python reading's verdict for the same payload; when given and
// the two readings disagree, one line is appended to the local shadow log
// (see shadow.go). See docs/push-guard-parser.md for the design.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

var shellToolName = regexp.MustCompile(`(?i)bash|shell|exec|command|terminal`)
var commandFields = []string{"command", "cmd", "argv", "script", "shell_command"}

// payloadCommands returns the command values to check, nil to pass, or an
// error when a shell tool payload has no recognised command (fail closed).
// It mirrors payload_commands in push-guard.py.
func payloadCommands(raw []byte) ([]any, error) {
	var payload any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, fmt.Errorf("bad JSON")
	}
	obj, ok := payload.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("payload is not an object")
	}
	name, _ := obj["tool_name"].(string)
	if obj["tool_name"] != nil && name == "" {
		name = fmt.Sprint(obj["tool_name"])
	}
	switch in := obj["tool_input"].(type) {
	case string:
		return []any{in}, nil
	case map[string]any:
		var found []any
		for _, f := range commandFields {
			if v, ok := in[f]; ok {
				found = append(found, v)
			}
		}
		if len(found) > 0 {
			return found, nil
		}
	}
	if name != "" && !shellToolName.MatchString(name) {
		return nil, nil
	}
	return nil, fmt.Errorf("shell tool payload without a recognised command field")
}

// decide checks every command value. It returns the shown command and the
// finding, or a nil finding to allow.
func decide(raw []byte, readings []reading) (string, *finding) {
	commands, err := payloadCommands(raw)
	if err != nil {
		return "", &finding{Rule: "bad-payload", Detail: err.Error()}
	}
	for _, c := range commands {
		switch v := c.(type) {
		case string:
			if f := checkString(v, readings); f != nil {
				return v, f
			}
		case []any:
			argv := make([]string, len(v))
			for i, x := range v {
				s, ok := x.(string)
				if !ok {
					return "", &finding{Rule: "bad-payload", Detail: "unrecognised command field type"}
				}
				argv[i] = s
			}
			if f := checkArgv(argv, readings); f != nil {
				return strings.Join(argv, " "), f
			}
		default:
			return "", &finding{Rule: "bad-payload", Detail: "unrecognised command field type"}
		}
	}
	return firstCommand(commands), nil
}

func firstCommand(commands []any) string {
	for _, c := range commands {
		switch v := c.(type) {
		case string:
			return v
		case []any:
			parts := make([]string, 0, len(v))
			for _, x := range v {
				parts = append(parts, fmt.Sprint(x))
			}
			return strings.Join(parts, " ")
		}
	}
	return ""
}

func hookJSON(decision, reason string) string {
	out, _ := json.Marshal(map[string]any{
		"hookSpecificOutput": map[string]string{
			"hookEventName":            "PreToolUse",
			"permissionDecision":       decision,
			"permissionDecisionReason": reason,
		},
	})
	return string(out)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

func main() {
	decision := flag.String("decision", "ask", "ask or deny")
	dialectName := flag.String("dialect", "both", "bash, zsh or both")
	python := flag.String("python", "", "the Python reading's verdict (allow, push or error), for the shadow log")
	flag.Parse()
	if *decision != "ask" && *decision != "deny" {
		*decision = "deny"
	}
	readings, err := readingsFor(*dialectName)
	if err != nil {
		// An unknown dialect falls back to the strictest set.
		readings, _ = readingsFor("both")
	}
	raw, err := io.ReadAll(os.Stdin)
	var shown string
	var f *finding
	if err != nil {
		f = &finding{Rule: "bad-payload", Detail: "could not read stdin"}
	} else {
		shown, f = decide(raw, readings)
	}
	if f == nil {
		fmt.Println("allow")
	} else {
		reason := "push guard (go reading, " + f.Rule + "): " + f.Detail
		if f.Rule == "push" {
			reason = "push guard: " + f.Detail + ": " + truncate(shown, 100)
		}
		fmt.Println(hookJSON(*decision, reason))
	}
	// The decision is out before the shadow log is touched.
	if *python != "" {
		shadowLog(shown, *python, f)
	}
}
