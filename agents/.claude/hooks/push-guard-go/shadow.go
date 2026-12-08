package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// The shadow log records every payload where the Go and Python readings
// disagree, so the Go reading can be judged before the Python one is dropped.
// It stays on this machine, holds only the command, both decisions and the
// rule, and is rotated at 1 MB (one previous file, disagree.jsonl.1).
const shadowMax = 1 << 20

func shadowPath() string {
	dir := os.Getenv("XDG_STATE_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		dir = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(dir, "push-guard", "disagree.jsonl")
}

type shadowEntry struct {
	Command string `json:"command"`
	Python  string `json:"python"`
	Go      string `json:"go"`
	Rule    string `json:"rule"`
}

// shadowLog appends one line when the readings disagree. Errors are ignored:
// the log must never change a decision.
func shadowLog(command, python string, f *finding) {
	goDenies := f != nil
	pythonDenies := python != "allow"
	if goDenies == pythonDenies {
		return
	}
	entry := shadowEntry{Command: command, Python: python, Go: "allow"}
	if goDenies {
		entry.Go, entry.Rule = "deny", f.Rule
	}
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	p := shadowPath()
	if p == "" {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	if st, err := os.Stat(p); err == nil && st.Size()+int64(len(line))+1 > shadowMax {
		_ = os.Rename(p, p+".1")
	}
	out, err := os.OpenFile(p, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return
	}
	defer out.Close()
	_, _ = out.Write(append(line, '\n'))
}
