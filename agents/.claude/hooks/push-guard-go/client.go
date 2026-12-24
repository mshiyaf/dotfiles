package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// commandCode is the only --client. Command Code renames key aliases (and drops
// a trailing ? or *) after the hook, and appends each of `args`, single-quoted,
// to the command.
const commandCode = "commandcode"

// clientAllow is what both this binary and push-guard.py print to allow when
// there is a client, so that silence (a damaged guard) is not an allow.
const clientAllow = `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}`

var (
	commandCodeAliases = []string{"bash", "shell", "commandLine"}
	commandCodeDirs    = []string{"cwd", "directory", "dir", "working_directory", "workingDirectory", "workdir", "folder"}
)

// decideClient is decide, then for a client the other commands it may run from
// the payload. The extra check follows the unchanged one, so it can only add
// denials.
func decideClient(raw []byte, readings []reading, client string) (string, *finding) {
	if client != "" {
		// Command Code does not say which shell runs its commands.
		readings = slices.Clone(readings)
		for i := range readings {
			readings[i].ownZsh = false
		}
	}
	shown, f := decide(raw, readings)
	if f != nil || client != commandCode {
		return shown, f
	}
	commands, dirs, err := commandCodeCommands(raw)
	if err != nil {
		return "", &finding{Rule: "bad-payload", Detail: err.Error()}
	}
	for _, dir := range dirs {
		if s, f := decideCommands(commands, dir, readings, true); f != nil {
			return s, f
		}
	}
	return shown, nil
}

// commandCodeCommands returns every command field, on its own and with every
// args field, and every directory they might run in (for Git aliases). The
// payload has already been accepted by decide.
func commandCodeCommands(raw []byte) ([]any, []string, error) {
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, nil, fmt.Errorf("bad JSON")
	}
	input, ok := payload["tool_input"].(map[string]any)
	if !ok || payload["tool_name"] == fileEditTool {
		return nil, nil, nil
	}
	_, base, err := payloadCommands(raw)
	if err != nil {
		return nil, nil, err
	}
	session, _ := payload["cwd"].(string)

	keys := make([]string, 0, len(input))
	for k := range input {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	var commands []any
	var argLists [][]string
	// The folder the guard reads (workdir, else the session's), then the others it
	// could be: Command Code may drop `workdir` and run in the session folder or
	// in the one it runs the hook in.
	dirs := []string{base}
	addDir := func(dir string) {
		if !slices.Contains(dirs, dir) {
			dirs = append(dirs, dir)
		}
	}
	addDir(session)
	if process, err := os.Getwd(); err == nil {
		addDir(process)
	}
	for _, key := range keys {
		value := input[key]
		name, found := strings.CutSuffix(key, "?")
		if !found {
			name = strings.TrimSuffix(key, "*")
		}
		isArgs := name == "args"
		isCommand := slices.Contains(commandFields, name) || slices.Contains(commandCodeAliases, name)
		isDir := slices.Contains(commandCodeDirs, name)
		if m, empty := value.(map[string]any); value == nil || empty && len(m) == 0 {
			continue
		}
		if isDir {
			dir, _ := value.(string)
			if dir != "" && !filepath.IsAbs(dir) && filepath.IsAbs(session) {
				dir = session + string(filepath.Separator) + dir
			}
			addDir(dir)
			continue
		}
		if !isArgs && !isCommand {
			continue
		}
		if s, ok := value.(string); ok {
			if !isArgs {
				commands = append(commands, s)
				continue
			}
			// One string is one argument, or a JSON array of them.
			var list []any
			if json.Unmarshal([]byte(s), &list) != nil || list == nil {
				list = []any{s}
			}
			value = list
		}
		list, ok := value.([]any)
		if !ok {
			return nil, nil, fmt.Errorf("unreadable %s field", name)
		}
		words := make([]string, len(list))
		for i, x := range list {
			if words[i], ok = x.(string); !ok {
				return nil, nil, fmt.Errorf("unreadable %s field", name)
			}
		}
		if isArgs {
			argLists = append(argLists, words)
		} else {
			commands = append(commands, list)
		}
	}

	for _, command := range commands[:len(commands):len(commands)] {
		for _, args := range argLists {
			switch v := command.(type) {
			case string:
				for _, a := range args {
					v += " '" + strings.ReplaceAll(a, "'", `'\''`) + "'"
				}
				commands = append(commands, v)
			case []any:
				joined := slices.Clone(v)
				for _, a := range args {
					joined = append(joined, a)
				}
				commands = append(commands, joined)
			}
		}
	}
	return commands, dirs, nil
}
