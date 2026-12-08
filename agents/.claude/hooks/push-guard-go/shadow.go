package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf8"
)

// The shadow log records every payload where the Go and Python readings
// disagree, so the Go reading can be judged before the Python one is dropped.
// It stays on this machine, holds only the command (capped), both decisions,
// which reading denied and the rule, and is rotated at 1 MB (one previous file,
// disagree.jsonl.1).
// It is written only to a regular file owned by this user, in a real (not
// symlinked) directory owned by this user: never through a symlink, and never
// blocking on a FIFO or device.
const shadowMax = 1 << 20

// shadowRecordMax caps the command text in one record, so no single record can
// outgrow the rotation; a cut command is marked "truncated".
const shadowRecordMax = 4 << 10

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
	Command   string `json:"command"`
	Truncated bool   `json:"truncated,omitempty"`
	Python    string `json:"python"`
	Go        string `json:"go"`
	DeniedBy  string `json:"denied_by"`
	Rule      string `json:"rule"`
}

// shadowLog appends one line when the readings disagree. Errors are ignored:
// the log must never change a decision.
func shadowLog(command, python string, f *finding) {
	goDenies := f != nil
	pythonDenies := python != "allow"
	if goDenies == pythonDenies {
		return
	}
	entry := shadowEntry{Command: command, Python: python, Go: "allow", DeniedBy: "python", Rule: "python-" + python}
	if goDenies {
		entry.Go, entry.DeniedBy, entry.Rule = "deny", "go", f.Rule
	}
	if len(command) > shadowRecordMax {
		cut := shadowRecordMax
		for cut > 0 && !utf8.RuneStart(command[cut]) {
			cut--
		}
		entry.Command, entry.Truncated = command[:cut], true
	}
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	p := shadowPath()
	if p == "" {
		return
	}
	out := openShadow(p)
	if out == nil {
		return
	}
	if st, err := out.Stat(); err == nil && st.Size()+int64(len(line))+1 > shadowMax {
		out.Close()
		if err := os.Rename(p, p+".1"); err != nil {
			return
		}
		if out = openShadow(p); out == nil {
			return
		}
	}
	defer out.Close()
	_, _ = out.Write(append(line, '\n'))
}

// openShadow opens the log for appending, or returns nil when it is not safe to.
func openShadow(p string) *os.File {
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil
	}
	uid := os.Getuid()
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() || !ownedBy(st, uid) {
		return nil
	}
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return nil
	}
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() || !ownedBy(st, uid) {
		f.Close()
		return nil
	}
	return f
}

func ownedBy(st os.FileInfo, uid int) bool {
	sys, ok := st.Sys().(*syscall.Stat_t)
	return ok && int(sys.Uid) == uid
}
