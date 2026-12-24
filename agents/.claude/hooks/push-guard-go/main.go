// Command push-guard is the push guard hook: push-guard.sh execs it, when it
// has been built, with the hook's arguments and stdin. It runs the Python guard
// (push-guard.py) as a child and its own reading, which parses the command with
// mvdan.cc/sh and walks the syntax tree for any `git push`, and denies if either
// denies or fails. It prints nothing to allow, or one PreToolUse hook decision.
//
// Usage: push-guard --helper=PATH [ask|deny] [--dialect bash|zsh|both]
// PATH is the push-guard.py beside the invoked push-guard.sh, which passes it.
// The test build (-tags pushguard_goonly) also takes --go-only.
//
// See hook.go for the process handling and time budget, shadow.go for the local
// log of disagreements, and docs/push-guard-parser.md for the design.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

var shellToolName = regexp.MustCompile(`(?i)bash|shell|exec|command|terminal`)
var commandFields = []string{"command", "cmd", "argv", "script", "shell_command"}

// fileEditTool is Codex's file-edit tool. Codex runs PreToolUse hooks for it
// too (agents/.codex/hooks.json sets no matcher), with tool_name "apply_patch"
// and the patch text, not a shell command, in tool_input.command. A payload
// whose tool_name is exactly this string has nothing to check; any other name
// is read as before. A shell command that runs apply_patch is still checked by
// its own (shell tool) payload.
const fileEditTool = "apply_patch"

// payloadCommands returns the command values to check and their working
// directory. A shell tool payload without a recognised command is an error.
func payloadCommands(raw []byte) ([]any, string, error) {
	// encoding/json would replace invalid UTF-8 with U+FFFD and read on; the
	// payload must be read exactly as sent or not at all.
	if bytes.IndexByte(raw, 0) >= 0 {
		return nil, "", fmt.Errorf("NUL byte in the payload")
	}
	if !utf8.Valid(raw) {
		return nil, "", fmt.Errorf("invalid UTF-8 in the payload")
	}
	var payload any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, "", fmt.Errorf("bad JSON")
	}
	obj, ok := payload.(map[string]any)
	if !ok {
		return nil, "", fmt.Errorf("payload is not an object")
	}
	cwd, _ := obj["cwd"].(string)
	name, _ := obj["tool_name"].(string)
	if name == fileEditTool {
		return nil, cwd, nil
	}
	if obj["tool_name"] != nil && name == "" {
		name = fmt.Sprint(obj["tool_name"])
	}
	switch in := obj["tool_input"].(type) {
	case string:
		return []any{in}, cwd, nil
	case map[string]any:
		var found []any
		for _, f := range commandFields {
			if v, ok := in[f]; ok {
				found = append(found, v)
			}
		}
		if len(found) > 0 {
			if workdir, present := in["workdir"]; present {
				dir, _ := workdir.(string)
				if dir != "" && !filepath.IsAbs(dir) && filepath.IsAbs(cwd) {
					// Preserve path components so the OS resolves symlinks
					// and parent directories just as it does for the shell.
					dir = cwd + string(filepath.Separator) + dir
				}
				// An invalid override must not fall back to the session directory.
				cwd = dir
			}
			return found, cwd, nil
		}
	}
	if name != "" && !shellToolName.MatchString(name) {
		return nil, cwd, nil
	}
	return nil, "", fmt.Errorf("shell tool payload without a recognised command field")
}

// decide checks every command value. It returns the shown command and the
// finding, or a nil finding to allow.
func decide(raw []byte, readings []reading) (string, *finding) {
	return decideWithInference(raw, readings, true)
}

func decideWithInference(raw []byte, readings []reading, inference bool) (string, *finding) {
	commands, cwd, err := payloadCommands(raw)
	if err != nil {
		return "", &finding{Rule: "bad-payload", Detail: err.Error()}
	}
	return decideCommands(commands, cwd, readings, inference)
}

func decideCommands(commands []any, cwd string, readings []reading, inference bool) (string, *finding) {
	// Keep the baseline reading whole. Inference starts a fresh walk with
	// its own function scan while reusing the same disk alias lookups.
	in := &inspection{cwd: cwd}
	shown, f := in.checkCommands(commands, readings)
	if f != nil || !inference {
		return shown, f
	}
	in.inference = true
	if shown, f := in.checkCommands(commands, readings); f != nil {
		return shown, f
	}
	// The zsh forms get a third walk, so that nothing they add to the lists of
	// values can take the place of something the older readings find.
	in.forms = true
	return in.checkCommands(commands, readings)
}

func (in *inspection) checkCommands(commands []any, readings []reading) (string, *finding) {
	for _, c := range commands {
		switch v := c.(type) {
		case string:
			if f := in.checkString(v, readings); f != nil {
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
			if f := in.checkArgv(argv, readings); f != nil {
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
	runHook(os.Args[1:], os.Stdin)
}
