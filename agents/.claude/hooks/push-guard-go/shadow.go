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
// It is written only to a regular file owned by this user, reached from the base
// directory ($XDG_STATE_HOME or $HOME) through real directories owned by this
// user, each opened with O_NOFOLLOW: never through a symlink, and never blocking
// on a FIFO or device. Logging never changes or delays a decision: main prints
// the decision first and bounds the logging time.
const shadowMax = 1 << 20

// shadowRecordMax caps the command text in one record, so no single record can
// outgrow the rotation; a cut command is marked "truncated".
const shadowRecordMax = 4 << 10

// shadowBase returns the trusted base directory and the directories below it
// that lead to the log: $XDG_STATE_HOME/push-guard, or
// $HOME/.local/state/push-guard. A relative XDG_STATE_HOME is invalid (XDG
// spec) and ignored.
func shadowBase() (string, []string) {
	if dir := os.Getenv("XDG_STATE_HOME"); filepath.IsAbs(dir) {
		return dir, []string{"push-guard"}
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", nil
	}
	return home, []string{".local", "state", "push-guard"}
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
	dir := openStateDir()
	if dir < 0 {
		return
	}
	defer syscall.Close(dir)
	out := openShadow(dir)
	if out == nil {
		return
	}
	if st, err := out.Stat(); err == nil && st.Size()+int64(len(line))+1 > shadowMax {
		out.Close()
		if err := syscall.Renameat(dir, shadowName, dir, shadowName+".1"); err != nil {
			return
		}
		if out = openShadow(dir); out == nil {
			return
		}
	}
	defer out.Close()
	_, _ = out.Write(append(line, '\n'))
}

const shadowName = "disagree.jsonl"

// openStateDir opens the log's directory and returns its descriptor, or -1.
// The base must be a directory owned by this user; every directory below it is
// opened with O_NOFOLLOW (created 0700 when missing) and must be a real
// directory owned by this user, so a symlinked ~/.local or ~/.local/state is
// refused rather than followed.
func openStateDir() int {
	base, below := shadowBase()
	if base == "" {
		return -1
	}
	const dirFlags = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_CLOEXEC | syscall.O_NONBLOCK
	uid := os.Getuid()
	fd, err := syscall.Open(base, dirFlags, 0)
	if err == syscall.ENOENT {
		// The base is trusted as named; only what lies below it is walked.
		if os.MkdirAll(base, 0o700) != nil {
			return -1
		}
		fd, err = syscall.Open(base, dirFlags, 0)
	}
	if err != nil {
		return -1
	}
	if !fdOwnedBy(fd, uid, syscall.S_IFDIR) {
		syscall.Close(fd)
		return -1
	}
	for _, name := range below {
		next, err := syscall.Openat(fd, name, dirFlags|syscall.O_NOFOLLOW, 0)
		if err == syscall.ENOENT {
			if err := syscall.Mkdirat(fd, name, 0o700); err != nil && err != syscall.EEXIST {
				syscall.Close(fd)
				return -1
			}
			next, err = syscall.Openat(fd, name, dirFlags|syscall.O_NOFOLLOW, 0)
		}
		syscall.Close(fd)
		if err != nil {
			return -1
		}
		if !fdOwnedBy(next, uid, syscall.S_IFDIR) {
			syscall.Close(next)
			return -1
		}
		fd = next
	}
	return fd
}

// openShadow opens the log in dir for appending, or returns nil when it is not
// safe to: never through a symlink, never blocking on a FIFO or device.
func openShadow(dir int) *os.File {
	fd, err := syscall.Openat(dir, shadowName, syscall.O_WRONLY|syscall.O_APPEND|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil
	}
	if !fdOwnedBy(fd, os.Getuid(), syscall.S_IFREG) {
		syscall.Close(fd)
		return nil
	}
	return os.NewFile(uintptr(fd), shadowName)
}

// fdOwnedBy reports whether fd is of the given type (S_IFDIR, S_IFREG) and owned by uid.
func fdOwnedBy(fd, uid int, kind uint32) bool {
	var st syscall.Stat_t
	return syscall.Fstat(fd, &st) == nil && st.Mode&syscall.S_IFMT == kind && int(st.Uid) == uid
}
