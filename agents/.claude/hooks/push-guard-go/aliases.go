package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	aliasTimeout = 120 * time.Millisecond
	aliasBudget  = 350 * time.Millisecond
	maxAliasRead = 64 << 10
)

type inspection struct {
	cwd       string
	inference bool
	forms     bool // the walk that also reads the zsh forms (zsh_forms.go)
	reads     map[string]aliasRead
	deadline  time.Time
	pushText  bool            // some text read so far mentions a push
	oldDenial bool            // see odd_quotes.go
	inherited bool            // see odd_quotes.go
	sources   map[string]bool // texts for deniedBefore
}

type aliasRead struct {
	entries []aliasEntry
	ok      bool
}

type aliasEntry struct {
	name, command string
	scoped        bool
	hasValue      bool
}

func (w *walker) resolveAlias(ctx gitContext, sub string) (string, bool, bool) {
	if ctx.uncertain {
		return "", false, false
	}

	// Git applies environment config first, then command-line -c values.
	// When the shell may have changed, only explicit -c values are usable.
	var params []string
	if !ctx.shellChanged {
		var ok bool
		params, ok = configFromEnv(ctx.env)
		if !ok {
			return "", false, false
		}
	}
	entries := make([]aliasEntry, 0, len(params)+len(ctx.config))
	for _, param := range append(params, ctx.config...) {
		key, val, hasValue := strings.Cut(param, "=")
		if configAffectsAliases(key) && !strings.HasPrefix(strings.ToLower(key), "alias.") {
			return "", false, false
		}
		if entry, ok := parseAliasEntry(key, val, hasValue); ok {
			entries = append(entries, entry)
		}
	}
	if entry, found := lastAlias(entries, sub); found {
		return entry.command, true, entry.hasValue
	}
	if knownExternalGitCommands[sub] {
		return "", false, true
	}
	if ctx.shellChanged {
		return "", false, false
	}
	read := w.inspection.readAliases(ctx.selectors)
	entry, found := lastAlias(read.entries, sub)
	return entry.command, found, read.ok && (!found || entry.hasValue)
}

// A separate shell assignment or directory change can affect the repository
// and exported configuration. A per-call environment can be interpreted
// directly, but the flow-insensitive pass cannot establish other changes.
func (w *walker) aliasContextChanged(localEnv []gitEnvVar) bool {
	if _, unknownWrites := w.constants[""]; unknownWrites || w.cwdChanged {
		return true
	}
	for name := range w.constants {
		if name == "HOME" || name == "PATH" || name == "XDG_CONFIG_HOME" || name == "GIT_DIR" || name == "GIT_COMMON_DIR" ||
			name == "GIT_WORK_TREE" || name == "GIT_NAMESPACE" || name == "GIT_EXEC_PATH" ||
			name == "GIT_CEILING_DIRECTORIES" || name == "GIT_DISCOVERY_ACROSS_FILESYSTEM" ||
			name == "GIT_CONFIG" || strings.HasPrefix(name, "GIT_CONFIG_") {
			found := false
			for _, e := range localEnv {
				if e.name == name {
					found = true
					break
				}
			}
			if !found {
				return true
			}
		}
	}
	return false
}

func configFromEnv(overrides []gitEnvVar) ([]string, bool) {
	vals := map[string]value{}
	for _, entry := range overrides {
		vals[entry.name] = entry.val
		if !entry.val.known {
			return nil, false
		}
	}
	get := func(name string) (string, bool) {
		if v, found := vals[name]; found {
			return v.text, true
		}
		return os.LookupEnv(name)
	}
	var params []string
	if raw, _ := get("GIT_CONFIG_COUNT"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > maxFieldChoices {
			return nil, false
		}
		for i := 0; i < n; i++ {
			suffix := strconv.Itoa(i)
			key, hasKey := get("GIT_CONFIG_KEY_" + suffix)
			val, hasValue := get("GIT_CONFIG_VALUE_" + suffix)
			if !hasKey || !hasValue || key == "" || strings.ContainsRune(key, '=') {
				return nil, false
			}
			params = append(params, key+"="+val)
		}
	}
	raw, _ := get("GIT_CONFIG_PARAMETERS")
	for len(raw) > 0 {
		key, tail, ok := gitConfigQuote(raw)
		if !ok {
			return nil, false
		}
		if value, attached := strings.CutPrefix(tail, "="); attached {
			if strings.HasPrefix(value, "'") {
				val, rest, ok := gitConfigQuote(value)
				if !ok {
					return nil, false
				}
				key, tail = key+"="+val, rest
			} else {
				tail = value
			}
		}
		next := strings.TrimLeft(tail, " \t\r\n\v\f")
		if tail != "" && next == tail {
			return nil, false
		}
		params = append(params, key)
		raw = next
	}
	return params, true
}

// Git stores each parameter as 'key=value' or 'key'='value'. A quoted
// fragment can be joined to the next through an escaped quote or bang.
func gitConfigQuote(s string) (string, string, bool) {
	var out strings.Builder
	for {
		quoted, ok := strings.CutPrefix(s, "'")
		if !ok {
			return "", "", false
		}
		part, tail, ok := strings.Cut(quoted, "'")
		if !ok {
			return "", "", false
		}
		out.WriteString(part)
		if !strings.HasPrefix(tail, `\'`) && !strings.HasPrefix(tail, `\!`) {
			return out.String(), tail, true
		}
		out.WriteByte(tail[1])
		s = tail[2:]
	}
}

func parseAliasEntry(key, val string, hasValue bool) (aliasEntry, bool) {
	if len(key) <= len("alias.") || !strings.EqualFold(key[:len("alias.")], "alias.") {
		return aliasEntry{}, false
	}
	name := key[len("alias."):]
	if !strings.ContainsRune(name, '.') {
		return aliasEntry{name: name, command: val, hasValue: hasValue}, true
	}
	name, ok := strings.CutSuffix(name, ".command")
	return aliasEntry{name: name, command: val, hasValue: hasValue, scoped: name != ""}, ok
}

func lastAlias(entries []aliasEntry, name string) (aliasEntry, bool) {
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		if e.name == name || !e.scoped && strings.EqualFold(e.name, name) {
			return e, true
		}
	}
	return aliasEntry{}, false
}

func (in *inspection) readAliases(selectors []string) aliasRead {
	if in.reads == nil {
		in.reads = make(map[string]aliasRead)
		in.deadline = time.Now().Add(aliasBudget)
	}
	key := strings.Join(selectors, "\x00")
	if cached, ok := in.reads[key]; ok {
		return cached
	}
	if len(in.reads) >= 12 || time.Until(in.deadline) <= 0 {
		return aliasRead{}
	}
	deadline := in.deadline
	if perRead := time.Now().Add(aliasTimeout); perRead.Before(deadline) {
		deadline = perRead
	}
	result := readGitAliases(in.cwd, selectors, deadline)
	in.reads[key] = result
	return result
}

// A test binary can select the fixture git on PATH. The live hook only calls
// the system Git and feeds it a fixed, read-only command with no pager.
var aliasGitPath = "/usr/bin/git"

func readGitAliases(cwd string, selectors []string, deadline time.Time) aliasRead {
	if !filepath.IsAbs(cwd) {
		return aliasRead{}
	}
	fd, err := syscall.Open(cwd, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return aliasRead{}
	}
	_ = syscall.Close(fd)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	args := []string{"--no-pager"}
	args = append(args, selectors...)
	args = append(args, "config", "--null", "--get-regexp", `^alias\.`)
	cmd := exec.CommandContext(ctx, aliasGitPath, args...)
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 25 * time.Millisecond
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		// GIT_CONFIG only affects the config subcommand. Trace output can
		// write to an inherited path and is irrelevant to the queried data.
		if key != "GIT_CONFIG" && key != "PWD" && !configParameterVar(key) && !strings.HasPrefix(key, "GIT_TRACE") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	cmd.Env = append(cmd.Env, "LC_ALL=C", "PWD="+cwd)
	stdout, stderr := &aliasBuffer{}, &aliasBuffer{}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err = cmd.Run()
	if ctx.Err() != nil || stderr.buf.Len() != 0 || stdout.overflow || stderr.overflow {
		return aliasRead{}
	}
	if err != nil {
		var exit *exec.ExitError
		// git config exits 1, silently, when there are no matching keys.
		return aliasRead{ok: errors.As(err, &exit) && exit.ExitCode() == 1 && stdout.buf.Len() == 0}
	}
	records := stdout.buf.String()
	var entries []aliasEntry
	for len(records) > 0 {
		record, rest, terminated := strings.Cut(records, "\x00")
		key, val, hasValue := strings.Cut(record, "\n")
		if !terminated || !strings.HasPrefix(key, "alias.") || len(key) == len("alias.") {
			return aliasRead{}
		}
		if entry, ok := parseAliasEntry(key, val, hasValue); ok {
			entries = append(entries, entry)
		}
		records = rest
	}
	return aliasRead{entries: entries, ok: stdout.buf.Len() > 0}
}

type aliasBuffer struct {
	buf      bytes.Buffer
	overflow bool
}

func (b *aliasBuffer) Write(p []byte) (int, error) {
	if len(p) > maxAliasRead-b.buf.Len() {
		b.overflow = true
		return 0, errors.New("git alias output exceeded limit")
	}
	return b.buf.Write(p)
}
